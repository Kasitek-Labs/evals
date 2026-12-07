import type { Components } from "react-markdown";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

function safeImageSource(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (/^https?:\/\//i.test(value)) return value;
  if (/^\/(?!\/)/.test(value)) return value;
  return null;
}

const components: Components = {
  a: ({ node: _node, children, ...props }) => (
    <a {...props} target="_blank" rel="noopener noreferrer">{children}</a>
  ),
  img: ({ node: _node, src, alt, title }) => {
    const safe = safeImageSource(src);
    if (!safe) return <span className="markdown-image-blocked">{alt || "Image"}</span>;
    return <img src={safe} alt={alt ?? ""} title={title} loading="lazy" referrerPolicy="no-referrer" />;
  },
  table: ({ node: _node, children, ...props }) => (
    <div className="markdown-table">
      <table {...props}>{children}</table>
    </div>
  ),
};

/**
 * Assistant output is untrusted. Raw HTML is not rendered; links get
 * noopener/noreferrer and images must use http(s) or a root-relative path.
 */
export function Markdown({ text }: { text: string }) {
  return (
    <div className="markdown">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  );
}
