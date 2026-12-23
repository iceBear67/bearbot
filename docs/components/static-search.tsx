'use client';

import { useStaticSearch } from 'fumadocs-core/search/client';
import {
  SearchDialog,
  SearchDialogClose,
  SearchDialogContent,
  SearchDialogFooter,
  SearchDialogHeader,
  SearchDialogIcon,
  SearchDialogInput,
  SearchDialogList,
  SearchDialogOverlay,
} from 'fumadocs-ui/components/dialog/search';
import type { DefaultSearchDialogProps } from 'fumadocs-ui/components/dialog/search-default';
import { useMemo } from 'react';

export default function StaticSearchDialog({
  links = [],
  defaultTag: _defaultTag,
  tags: _tags,
  api: _api,
  delayMs: _delayMs,
  allowClear: _allowClear,
  footer,
  ...props
}: DefaultSearchDialogProps) {
  const search = useStaticSearch();
  const defaultItems = useMemo(() => {
    if (links.length === 0) return null;
    return links.map(([name, link]) => ({
      type: 'page' as const,
      id: name,
      content: name,
      url: link,
    }));
  }, [links]);

  return (
    <SearchDialog {...search} {...props}>
      <SearchDialogOverlay />
      <SearchDialogContent>
        <SearchDialogHeader>
          <SearchDialogIcon />
          <SearchDialogInput />
          <SearchDialogClose />
        </SearchDialogHeader>
        <SearchDialogList defaultItems={defaultItems} />
        {footer ? <SearchDialogFooter>{footer}</SearchDialogFooter> : null}
      </SearchDialogContent>
    </SearchDialog>
  );
}
