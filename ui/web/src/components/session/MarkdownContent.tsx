import React, { useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Check, Copy } from "lucide-react";

const CodeBlock: React.FC<{ className?: string; children?: React.ReactNode }> = ({ className, children }) => {
  const [copied, setCopied] = useState(false);
  const langMatch = /language-([^\s]+)/.exec(className ?? "");
  const lang = langMatch?.[1] ?? "";
  const raw = String(children ?? "").replace(/\n$/, "");

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(raw);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // Clipboard may be unavailable outside secure context.
    }
  };

  return (
    <div className="my-3 overflow-hidden rounded-2xl bg-md-terminal-bg text-md-terminal-fg">
      <div className="flex items-center justify-between bg-md-terminal-header px-3.5 py-1.5 text-[11px] text-md-terminal-fg/80">
        <span className="font-mono lowercase">{lang || "code"}</span>
        <button
          type="button"
          onClick={() => void handleCopy()}
          className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] text-md-terminal-fg/80 transition-colors hover:bg-white/10 hover:text-white"
        >
          {copied ? <Check className="h-3 w-3 text-[#6dd58c]" /> : <Copy className="h-3 w-3" />}
          <span>{copied ? "已复制" : "复制"}</span>
        </button>
      </div>
      <pre className="overflow-x-auto p-3.5 text-xs leading-relaxed">
        <code className="font-mono">{raw}</code>
      </pre>
    </div>
  );
};

export const MarkdownContent: React.FC<{ text: string; className?: string }> = ({ text, className = "" }) => {
  return (
    <div className={`text-[14.5px] leading-7 text-md-on-surface ${className}`}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          h1: ({ children }) => <h1 className="mb-3 mt-5 text-xl font-semibold tracking-tight first:mt-0">{children}</h1>,
          h2: ({ children }) => <h2 className="mb-2.5 mt-4 text-lg font-semibold tracking-tight first:mt-0">{children}</h2>,
          h3: ({ children }) => <h3 className="mb-2 mt-3.5 text-base font-semibold first:mt-0">{children}</h3>,
          h4: ({ children }) => <h4 className="mb-1.5 mt-3 text-sm font-semibold first:mt-0">{children}</h4>,
          p: ({ children }) => <p className="my-2.5 whitespace-pre-wrap break-words first:mt-0 last:mb-0">{children}</p>,
          ul: ({ children }) => <ul className="my-2.5 list-disc space-y-1 pl-6 first:mt-0 last:mb-0">{children}</ul>,
          ol: ({ children }) => <ol className="my-2.5 list-decimal space-y-1 pl-6 first:mt-0 last:mb-0">{children}</ol>,
          li: ({ children }) => <li className="leading-7">{children}</li>,
          blockquote: ({ children }) => (
            <blockquote className="my-3 border-l-3 border-md-outline pl-3.5 text-md-on-surface-variant">
              {children}
            </blockquote>
          ),
          hr: () => <hr className="my-4 border-md-outline-variant" />,
          a: ({ href, children }) => (
            <a
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              className="font-medium text-md-primary underline decoration-md-primary/40 underline-offset-2 hover:opacity-80"
            >
              {children}
            </a>
          ),
          table: ({ children }) => (
            <div className="my-3 overflow-x-auto rounded-2xl bg-md-surface-container-low">
              <table className="w-full border-collapse text-left text-xs">{children}</table>
            </div>
          ),
          thead: ({ children }) => <thead className="bg-md-surface-container-high">{children}</thead>,
          th: ({ children }) => (
            <th className="px-3 py-2 font-semibold text-md-on-surface">
              {children}
            </th>
          ),
          td: ({ children }) => (
            <td className="border-t border-md-outline-variant/35 px-3 py-2 text-md-on-surface-variant">
              {children}
            </td>
          ),
          pre: ({ children }) => <>{children}</>,
          code: ({ className: codeClass, children }) => {
            const str = String(children ?? "");
            const isBlock = Boolean(codeClass) || str.includes("\n");
            if (isBlock) {
              return <CodeBlock className={codeClass}>{children}</CodeBlock>;
            }
            return (
              <code className="rounded-md bg-md-surface-container-high px-1.5 py-0.5 font-mono text-[0.88em] text-md-on-surface">
                {children}
              </code>
            );
          },
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
};
