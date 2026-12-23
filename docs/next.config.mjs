import { createMDX } from 'fumadocs-mdx/next';

const withMDX = createMDX();

const isExport = process.env.DOCS_EXPORT === '1';
const basePath = isExport ? (process.env.DOCS_BASE_PATH ?? '/bearbot') : '';

/** @type {import('next').NextConfig} */
const config = {
  reactStrictMode: true,
  images: {
    unoptimized: true,
  },
  output: isExport ? 'export' : undefined,
  basePath: basePath || undefined,
  trailingSlash: isExport ? true : undefined,
  env: {
    NEXT_PUBLIC_BASE_PATH: basePath,
    NEXT_PUBLIC_DOCS_EXPORT: isExport ? '1' : '',
  },
  rewrites: isExport
    ? undefined
    : async () => [
        {
          source: '/docs/:path*.md',
          destination: '/llms.mdx/docs/:path*.md',
        },
        {
          source: '/docs/:path*.txt',
          destination: '/llms.mdx/docs/:path*.txt',
        },
      ],
};

export default withMDX(config);
