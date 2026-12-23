export function BuildInfo() {
  const commit = process.env.DOCS_COMMIT || process.env.GITHUB_SHA;
  const tag = process.env.DOCS_TAG || process.env.GITHUB_REF_NAME;
  if (!commit && !tag) return null;

  return (
    <p className="text-xs text-fd-muted-foreground">
      {tag ? (
        <span>
          标签 <code>{tag}</code>
        </span>
      ) : null}
      {tag && commit ? <span> · </span> : null}
      {commit ? (
        <span>
          提交 <code>{commit}</code>
        </span>
      ) : null}
    </p>
  );
}
