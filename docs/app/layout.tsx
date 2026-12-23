import { RootProvider } from 'fumadocs-ui/provider/next';
import type { Metadata } from 'next';
import StaticSearchDialog from '@/components/static-search';
import { translations } from '@/lib/i18n';
import { isExport, withBasePath } from '@/lib/base-path';
import { gitConfig } from '@/lib/shared';
import './global.css';

const siteUrl =
  process.env.DOCS_SITE_URL ||
  (isExport
    ? `https://${gitConfig.user.toLowerCase()}.github.io/${gitConfig.repo}`
    : 'http://localhost:3000');

export const metadata: Metadata = {
  metadataBase: new URL(siteUrl),
  title: {
    default: 'bearbot 文档',
    template: '%s | bearbot 文档',
  },
  description: 'bearbot 自我演进 IM 机器人的用户文档：部署、配置、聊天命令、Web 控制台与凭据库。',
  icons: {
    icon: withBasePath('/logo.png'),
  },
};

export default function Layout({ children }: LayoutProps<'/'>) {
  return (
    <html lang="zh-CN" suppressHydrationWarning>
      <body className="flex min-h-screen flex-col antialiased">
        <RootProvider
          i18n={{ locale: 'zh-CN', translations }}
          search={{ SearchDialog: StaticSearchDialog }}
        >
          {children}
        </RootProvider>
      </body>
    </html>
  );
}
