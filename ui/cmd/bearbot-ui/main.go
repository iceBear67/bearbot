package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"golang.org/x/sys/unix"

	"bearbot/ui/internal/ctlclient"
	"bearbot/ui/internal/server"
)

func main() {
	fs := flag.NewFlagSet("bearbot-ui", flag.ContinueOnError)
	fs.SetOutput(os.Stderr)
	ctlSock := fs.String("ctl-sock", "", "daemon 的 UI 控制 socket 路径")
	listenAddr := fs.String("listen", "127.0.0.1:18080", "HTTP 与 WebSocket 监听地址")
	baseURL := fs.String("base-url", "http://localhost:18080", "浏览器访问的基准地址")
	sessionTTLStr := fs.String("session-ttl", "12h", "浏览器会话有效期")
	if err := fs.Parse(os.Args[1:]); err != nil {
		os.Exit(2)
	}
	if *ctlSock == "" {
		fmt.Fprintln(os.Stderr, "bearbot-ui：缺少 --ctl-sock 参数")
		os.Exit(2)
	}
	sessionTTL, err := time.ParseDuration(*sessionTTLStr)
	if err != nil || sessionTTL <= 0 {
		fmt.Fprintf(os.Stderr, "bearbot-ui：无效的 --session-ttl %q\n", *sessionTTLStr)
		os.Exit(2)
	}
	if err := run(*ctlSock, *listenAddr, *baseURL, sessionTTL); err != nil {
		fmt.Fprintln(os.Stderr, "bearbot-ui："+err.Error())
		os.Exit(1)
	}
}

func run(ctlSock, listenAddr, baseURL string, sessionTTL time.Duration) error {
	if err := unix.Setrlimit(unix.RLIMIT_CORE, &unix.Rlimit{Cur: 0, Max: 0}); err != nil {
		return fmt.Errorf("设置 core dump 限制失败：%w", err)
	}
	if err := unix.Prctl(unix.PR_SET_DUMPABLE, 0, 0, 0, 0); err != nil {
		return fmt.Errorf("设置 PR_SET_DUMPABLE 失败：%w", err)
	}

	logger := log.New(os.Stderr, "bearbot-ui ", log.LstdFlags)
	ctl := ctlclient.New(ctlSock)
	srv := server.New(server.Options{
		BaseURL:    baseURL,
		SessionTTL: sessionTTL,
		Ctl:        ctl,
		Logger:     logger,
	})

	ln, err := net.Listen("tcp", listenAddr)
	if err != nil {
		return fmt.Errorf("监听 %s 失败：%w", listenAddr, err)
	}
	defer ln.Close()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// Pump daemon real-time events to WebSocket hub & handle auth_revoked.
	go func() {
		backoff := 500 * time.Millisecond
		for {
			if ctx.Err() != nil {
				return
			}
			started := time.Now()
			err := ctl.StreamEvents(ctx, srv.HandleDaemonEvent, srv.RevalidateSessions)
			if ctx.Err() != nil {
				return
			}
			if time.Since(started) >= 60*time.Second {
				backoff = 500 * time.Millisecond
			}
			logger.Printf("事件流中断，将在 %s 后重连：%v", backoff, err)
			timer := time.NewTimer(backoff)
			select {
			case <-timer.C:
			case <-ctx.Done():
				timer.Stop()
				return
			}
			backoff = min(backoff*2, 10*time.Second)
		}
	}()

	go func() {
		ticker := time.NewTicker(30 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				srv.RevalidateSessions()
			}
		}
	}()

	httpServer := &http.Server{
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		ErrorLog:          logger,
	}

	errCh := make(chan error, 1)
	go func() {
		logger.Printf("已启动，监听 %s，基准地址 %s，PID %d", ln.Addr(), baseURL, os.Getpid())
		if err := httpServer.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- err
		} else {
			errCh <- nil
		}
	}()

	signals := make(chan os.Signal, 2)
	signal.Notify(signals, syscall.SIGTERM, syscall.SIGINT)
	defer signal.Stop(signals)

	select {
	case sig := <-signals:
		logger.Printf("收到信号 %s，正在停止", sig)
	case err := <-errCh:
		cancel()
		return err
	}

	cancel()
	srv.Hub().CloseAll()
	shutCtx, shutCancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer shutCancel()
	_ = httpServer.Shutdown(shutCtx)
	return <-errCh
}
