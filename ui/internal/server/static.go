package server

import (
	"embed"
	"io/fs"
	"net/http"
	"path"
	"strings"
)

//go:embed all:dist
var embeddedDist embed.FS

func newStaticHandler() http.Handler {
	sub, err := fs.Sub(embeddedDist, "dist")
	if err != nil {
		panic(err)
	}
	fileServer := http.FileServer(http.FS(sub))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		rel := strings.TrimPrefix(r.URL.Path, "/ui")
		rel = strings.TrimPrefix(rel, "/")
		cleaned := path.Clean("/" + rel)
		cleaned = strings.TrimPrefix(cleaned, "/")
		if cleaned != "" && cleaned != "." {
			if info, err := fs.Stat(sub, cleaned); err == nil && !info.IsDir() {
				switch {
				case strings.HasPrefix(cleaned, "assets/"):
					w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
				case cleaned == "sw.js":
					w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
					w.Header().Set("Cache-Control", "no-cache")
					w.Header().Set("Service-Worker-Allowed", "/ui/")
				case cleaned == "manifest.webmanifest":
					w.Header().Set("Content-Type", "application/manifest+json; charset=utf-8")
					w.Header().Set("Cache-Control", "no-cache")
				case cleaned == "theme-init.js" || cleaned == "locale-init.js":
					w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
					w.Header().Set("Cache-Control", "no-cache")
				case strings.HasPrefix(cleaned, "icons/"):
					w.Header().Set("Cache-Control", "public, max-age=604800")
				}
				r2 := r.Clone(r.Context())
				r2.URL.Path = "/" + cleaned
				fileServer.ServeHTTP(w, r2)
				return
			}
		}
		indexData, err := fs.ReadFile(sub, "index.html")
		if err != nil {
			http.Error(w, "UI assets not built", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
		w.WriteHeader(http.StatusOK)
		if r.Method == http.MethodGet {
			_, _ = w.Write(indexData)
		}
	})
}
