package proto

import (
	"bufio"
	"bytes"
	"compress/flate"
	"compress/gzip"
	"compress/zlib"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
)

type contentCoding uint8

const (
	codingIdentity contentCoding = iota + 1
	codingGzip
	codingDeflate
)

func parseContentEncoding(header http.Header) (contentCoding, bool) {
	var values []string
	for _, v := range header.Values("Content-Encoding") {
		for _, part := range strings.Split(v, ",") {
			if t := strings.ToLower(strings.TrimSpace(part)); t != "" {
				values = append(values, t)
			}
		}
	}
	if len(values) == 0 {
		return codingIdentity, true
	}
	if len(values) != 1 {
		return 0, false
	}
	switch values[0] {
	case "identity":
		return codingIdentity, true
	case "gzip":
		return codingGzip, true
	case "deflate":
		return codingDeflate, true
	default:
		return 0, false
	}
}

type deflateFormat uint8

const (
	deflateZlib deflateFormat = iota + 1
	deflateRaw
)

func newCodingDecoder(r io.Reader, coding contentCoding) (io.Reader, func() error, deflateFormat, error) {
	switch coding {
	case codingIdentity:
		return r, func() error { return nil }, deflateZlib, nil
	case codingGzip:
		gr, err := gzip.NewReader(r)
		if err != nil {
			return nil, nil, 0, fmt.Errorf("解压 gzip 数据失败：%w", err)
		}
		return gr, gr.Close, deflateZlib, nil
	case codingDeflate:
		br := bufio.NewReader(r)
		head, err := br.Peek(2)
		if err != nil {
			if errors.Is(err, io.EOF) && len(head) == 0 {
				return bytes.NewReader(nil), func() error { return nil }, deflateZlib, nil
			}
			return nil, nil, 0, fmt.Errorf("读取 deflate 头失败：%w", err)
		}
		if cmf, flg := head[0], head[1]; cmf&0x0f == 8 && cmf>>4 <= 7 && (int(cmf)<<8|int(flg))%31 == 0 {
			zr, err := zlib.NewReader(br)
			if err != nil {
				return nil, nil, 0, fmt.Errorf("解压 deflate 数据失败：%w", err)
			}
			return zr, zr.Close, deflateZlib, nil
		}
		fr := flate.NewReader(br)
		return fr, fr.Close, deflateRaw, nil
	default:
		return nil, nil, 0, errors.New("不支持的 Content-Encoding")
	}
}

func drainCompressedTail(src io.Reader, coding contentCoding) (bool, error) {
	if coding == codingIdentity {
		return true, nil
	}
	const maxDrain = 64 << 10
	n, err := io.Copy(io.Discard, io.LimitReader(src, maxDrain))
	return n < maxDrain, err
}

type encoderFlusher interface {
	io.Writer
	Flush() error
	Close() error
}

func newEncodingWriter(dst io.Writer, coding contentCoding, deflateFmt deflateFormat) (encoderFlusher, error) {
	switch coding {
	case codingIdentity:
		return nopEncoderFlusher{Writer: dst}, nil
	case codingGzip:
		return gzip.NewWriter(dst), nil
	case codingDeflate:
		if deflateFmt == deflateRaw {
			return flate.NewWriter(dst, flate.DefaultCompression)
		}
		return zlib.NewWriter(dst), nil
	default:
		return nil, errors.New("不支持的 Content-Encoding")
	}
}

type nopEncoderFlusher struct{ io.Writer }

func (nopEncoderFlusher) Flush() error { return nil }
func (nopEncoderFlusher) Close() error { return nil }

func isSSEContentType(contentType string) bool {
	mt, _, _ := strings.Cut(contentType, ";")
	return strings.EqualFold(strings.TrimSpace(mt), "text/event-stream")
}

func isBlankLine(line []byte) bool {
	return len(line) > 0 && len(bytes.TrimSuffix(bytes.TrimSuffix(line, []byte("\n")), []byte("\r"))) == 0
}
