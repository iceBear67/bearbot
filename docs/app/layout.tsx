import { RootProvider } from 'fumadocs-ui/provider/next';
import type { Metadata } from 'next';
import { translations } from '@/lib/i18n';
import './global.css';

export const metadata: Metadata = {
  metadataBase: new URL('http://localhost:3000'),
  title: {
    default: 'bearbot 文档',
    template: '%s | bearbot 文档',
  },
  description: 'bearbot 自我演进 IM 机器人的用户文档：部署、配置、聊天命令、Web 控制台与凭据库。',
  icons: {
    icon: '/logo.png',
  },
};

export default function Layout({ children }: LayoutProps<'/'>) {
  return (
    <html lang="zh-CN" suppressHydrationWarning>
      <body className="flex min-h-screen flex-col antialiased">
        <RootProvider i18n={{ locale: 'zh-CN', translations }}>{children}</RootProvider>
      </body>
    </html>
  );
}
