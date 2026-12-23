import type { BaseLayoutProps } from 'fumadocs-ui/layouts/shared';
import { withBasePath } from './base-path';
import { appName, gitConfig } from './shared';

const navLinks = [
  {
    text: '快速开始',
    url: '/docs/getting-started/quick-start',
    on: 'menu' as const,
  },
  {
    text: '使用指南',
    url: '/docs/guides',
    on: 'menu' as const,
  },
  {
    text: '参考手册',
    url: '/docs/reference',
    on: 'menu' as const,
  },
  {
    text: '运维',
    url: '/docs/operations',
    on: 'menu' as const,
  },
];

export function baseOptions(options: { withLinks?: boolean } = {}): BaseLayoutProps {
  return {
    nav: {
      title: (
        <span className="flex items-center gap-2 font-semibold">
          <img src={withBasePath('/logo.png')} alt="" width={24} height={24} className="rounded-md" />
          <span>{appName}</span>
        </span>
      ),
    },
    githubUrl: `https://github.com/${gitConfig.user}/${gitConfig.repo}`,
    links: options.withLinks ? navLinks : [],
  };
}
