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
			t := strings.ToLower(strings.TrimSpace(part))
			if t != "" {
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

func isZlibHeader(b []byte) bool {
	if len(b) < 2 {
		return false
	}
	cmf, flg := b[0], b[1]
	if cmf&0x0f != 8 || cmf>>4 > 7 {
		return false
	}
	return (int(cmf)<<8|int(flg))%31 == 0
}

func newDeflateDecoder(r io.Reader) (io.ReadCloser, deflateFormat, error) {
	br := bufio.NewReader(r)
	head, err := br.Peek(2)
	if err != nil {
		if errors.Is(err, io.EOF) && len(head) == 0 {
			return io.NopCloser(bytes.NewReader(nil)), deflateZlib, nil
		}
		return nil, 0, fmt.Errorf("读取 deflate 头失败：%w", err)
	}
	if isZlibHeader(head) {
		zr, err := zlib.NewReader(br)
		if err != nil {
			return nil, 0, fmt.Errorf("解压 deflate 数据失败：%w", err)
		}
		return zr, deflateZlib, nil
	}
	return io.NopCloser(flate.NewReader(br)), deflateRaw, nil
}

type encoderFlusher interface {
	io.Writer
	Flush() error
	Close() error
}

func newDeflateEncoder(w io.Writer, format deflateFormat) (encoderFlusher, error) {
	if format == deflateRaw {
		return flate.NewWriter(w, flate.DefaultCompression)
	}
	return zlib.NewWriter(w), nil
}

func newGzipEncoder(w io.Writer) encoderFlusher {
	return gzip.NewWriter(w)
}

func newEncodingWriter(dst io.Writer, coding contentCoding, deflateFmt deflateFormat) (encoderFlusher, error) {
	switch coding {
	case codingIdentity:
		return nopEncoderFlusher{Writer: dst}, nil
	case codingGzip:
		return newGzipEncoder(dst), nil
	case codingDeflate:
		return newDeflateEncoder(dst, deflateFmt)
	default:
		return nil, errors.New("不支持的 Content-Encoding")
	}
}

type nopEncoderFlusher struct {
	io.Writer
}

func (nopEncoderFlusher) Flush() error { return nil }
func (nopEncoderFlusher) Close() error { return nil }

func isSSEContentType(contentType string) bool {
	if contentType == "" {
		return false
	}
	mt := contentType
	if i := strings.IndexByte(mt, ';'); i >= 0 {
		mt = mt[:i]
	}
	return strings.EqualFold(strings.TrimSpace(mt), "text/event-stream")
}

func isBlankLine(line []byte) bool {
	if len(line) == 0 {
		return false
	}
	if line[len(line)-1] == '\n' {
		line = line[:len(line)-1]
	}
	if len(line) > 0 && line[len(line)-1] == '\r' {
		line = line[:len(line)-1]
	}
	return len(line) == 0
}
