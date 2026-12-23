import type { ComponentType, SVGProps } from 'react';
import defaultMdxComponents from 'fumadocs-ui/mdx';
import { ImageZoom, Lightbox } from 'fumadocs-ui/components/image-zoom';
import { Steps, Step } from 'fumadocs-ui/components/steps';
import { Tabs, Tab } from 'fumadocs-ui/components/tabs';
import { Accordion, Accordions } from 'fumadocs-ui/components/accordion';
import { Mermaid } from 'fumadocs-mermaid/ui';
import { withBasePath } from '@/lib/base-path';
import {
  BookCheck,
  BookOpen,
  Bot,
  CircleQuestionMark,
  Compass,
  FileText,
  FolderOpen,
  HardDrive,
  KeyRound,
  LifeBuoy,
  MessageSquare,
  MessagesSquare,
  MonitorSmartphone,
  Rocket,
  ScrollText,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  UserPlus,
  Wrench,
} from 'lucide-react';
import type { MDXComponents } from 'mdx/types';

interface ScreenshotProps {
  src: string;
  alt: string;
  width?: number;
  height?: number;
  caption?: string;
  className?: string;
}

function Screenshot({ src, alt, width = 1440, height = 900, caption, className }: ScreenshotProps) {
  return (
    <figure className={className ? `my-6 ${className}` : 'my-6'}>
      <ImageZoom
        src={withBasePath(src)}
        alt={alt}
        width={width}
        height={height}
        className="rounded-xl border border-fd-border"
      />
      {caption ? (
        <figcaption className="mt-2 text-center text-sm text-fd-muted-foreground">
          {caption}
        </figcaption>
      ) : null}
    </figure>
  );
}

const icons: Record<string, ComponentType<SVGProps<SVGSVGElement>>> = {
  BookCheck,
  BookOpen,
  Bot,
  CircleQuestionMark,
  Compass,
  FileText,
  FolderOpen,
  HardDrive,
  KeyRound,
  LifeBuoy,
  MessageSquare,
  MessagesSquare,
  MonitorSmartphone,
  Rocket,
  ScrollText,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  UserPlus,
  Wrench,
};

export function getMDXComponents(components?: MDXComponents) {
  return {
    ...defaultMdxComponents,
    Steps,
    Step,
    Tabs,
    Tab,
    Accordion,
    Accordions,
    Screenshot,
    Lightbox,
    Mermaid,
    ...icons,
    ...components,
  } satisfies MDXComponents;
}

export const useMDXComponents = getMDXComponents;

declare global {
  type MDXProvidedComponents = ReturnType<typeof getMDXComponents>;
}
