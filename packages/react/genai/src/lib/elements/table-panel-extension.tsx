import { buttonVariants } from '@zukhruf/shadcn';
import { cn } from 'cn';
import type { Nodes } from 'hast';
import type { Root, Table } from 'mdast';
import type { LeafDirective } from 'mdast-util-directive';
import * as React from 'react';
import { type ComponentProps, useMemo } from 'react';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize, {
  type Options as SanitizeSchema,
} from 'rehype-sanitize';
import remarkDirective from 'remark-directive';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import remarkRehype from 'remark-rehype';
import {
  type AllowedTags,
  Block,
  type BlockProps,
  type ExtraProps,
  Streamdown,
  TableCopyDropdown,
  TableDownloadDropdown,
  defaultRehypePlugins,
  defaultRemarkPlugins,
  detectTextDirection,
  parseMarkdownIntoBlocks,
} from 'streamdown';
import { unified } from 'unified';
import { SKIP, visit } from 'unist-util-visit';

import { useGenaiMarkdown } from '../i18n/provider.tsx';
import { TablePanel } from '../ui/TablePanel.tsx';
import {
  type ImageUrlCheck,
  ImageUrlCheckContext,
  MarkdownImage,
} from './markdown-image.tsx';
import { MarkdownParagraph } from './markdown-paragraph.tsx';
import { normalizeStreamdownChildren } from './normalize-streamdown-children.ts';

export type TablePanelStreamdownProps = Omit<
  ComponentProps<typeof Streamdown>,
  'parseMarkdownIntoBlocksFn'
> & {
  tableActions?: React.ReactNode;
  /** Decides whether a remote image in the markdown loads; without it none loads. */
  imageUrlCheck?: ImageUrlCheck;
};

type StreamdownBlockComponent = NonNullable<
  TablePanelStreamdownProps['BlockComponent']
>;

const tablePanelTag = 'response-table-panel';
const tablePanelAttributes = ['title', 'description'];
const tableActionClassName = cn(
  buttonVariants({
    variant: 'ghost',
    size: 'icon-sm',
  }),
);

interface TablePanelNode {
  type: 'tablePanel';
  data: {
    hName: string;
    hProperties?: Record<string, string>;
  };
  children: [Table];
}

declare module 'mdast' {
  interface BlockContentMap {
    tablePanel: TablePanelNode;
  }

  interface RootContentMap {
    tablePanel: TablePanelNode;
  }
}

const tableDirectiveParser = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkDirective);

interface SourceRange {
  start: number;
  end: number;
}

const parseMarkdownWithTableDirectives: NonNullable<
  ComponentProps<typeof Streamdown>['parseMarkdownIntoBlocksFn']
> = (markdown) => {
  const blocks = parseMarkdownIntoBlocks(markdown);
  const directiveRanges = tableDirectiveRanges(markdown);

  if (directiveRanges.length === 0) return blocks;

  let offset = 0;
  const blockRanges = blocks.map((block) => {
    const range = { start: offset, end: offset + block.length };
    offset = range.end;
    return range;
  });
  const mergeWithPrevious = new Set<number>();

  for (const directiveRange of directiveRanges) {
    let foundFirstBlock = false;

    for (const [index, blockRange] of blockRanges.entries()) {
      const overlapsDirective =
        blockRange.start < directiveRange.end &&
        blockRange.end > directiveRange.start;

      if (!overlapsDirective) continue;
      if (foundFirstBlock) mergeWithPrevious.add(index);
      foundFirstBlock = true;
    }
  }

  return blocks.reduce<string[]>((groupedBlocks, block, index) => {
    if (mergeWithPrevious.has(index) && groupedBlocks.length > 0) {
      groupedBlocks[groupedBlocks.length - 1] += block;
    } else {
      groupedBlocks.push(block);
    }
    return groupedBlocks;
  }, []);
};

function isMarkdownTableDirective(
  node: { type: string } | undefined,
): node is LeafDirective {
  return (
    node?.type === 'leafDirective' && 'name' in node && node.name === 'table'
  );
}

function tableDirectiveBefore(
  children: readonly { type: string }[],
  index: number | undefined,
) {
  if (index === undefined) return undefined;
  const previous = children[index - 1];
  return isMarkdownTableDirective(previous) ? previous : undefined;
}

function tableDirectiveRanges(markdown: string): SourceRange[] {
  const ranges: SourceRange[] = [];
  const tree = tableDirectiveParser.parse(markdown);

  visit(tree, 'table', (table, index, parent) => {
    if (!parent) return;
    const directive = tableDirectiveBefore(parent.children, index);
    const start = directive?.position?.start.offset;
    const end = table.position?.end.offset;

    if (start !== undefined && end !== undefined) {
      ranges.push({ start, end });
    }
  });

  return ranges;
}

function directiveAttribute(
  directive: LeafDirective,
  attribute: 'title' | 'description',
) {
  const value = directive.attributes?.[attribute]?.trim();
  return value === '' ? undefined : value;
}

// Gives each table directive its title and description as text, and says
// whether the tree holds one.
function writeTableDirectiveText(tree: Root) {
  let hasTableDirective = false;

  visit(tree, 'leafDirective', (directive, index, parent) => {
    const next = index === undefined ? undefined : parent?.children[index + 1];
    if (directive.name !== 'table' || next?.type !== 'table') return;

    hasTableDirective = true;
    const metadata = [
      directiveAttribute(directive, 'title'),
      directiveAttribute(directive, 'description'),
    ]
      .filter(Boolean)
      .join(' ');
    directive.children = metadata ? [{ type: 'text', value: metadata }] : [];
  });

  return hasTableDirective;
}

// The block as the reader sees it: its HTML parsed into elements, as
// streamdown's static pass renders it.
const toReaderHtml = unified()
  .use(remarkRehype, { allowDangerousHtml: true })
  .use(rehypeRaw);

// Code renders left to right in any block, so it is no evidence, as in
// streamdown's static direction pass.
const codeTags = new Set(['code', 'kbd', 'pre', 'samp', 'var']);

function readerText(node: Nodes): string {
  if (node.type === 'text') return node.value;
  if (node.type === 'element' && codeTags.has(node.tagName)) return '';
  if (!('children' in node)) return '';
  return node.children.map(readerText).join('');
}

const letter = /\p{L}/u;

// The direction of the words a reader sees: tags and attributes, inline or a
// block of HTML on its own line, have no words of their own. A block without
// words, such as elements whose words are attributes the host draws, gets no
// direction and takes the page's, as streamdown's static pass leaves an
// element outside a paragraph; dir="auto" would not do: Chrome skips a
// descendant with its own dir, so it reads such a block left to right (#6240).
function textDirection(tree: Root) {
  const text = readerText(toReaderHtml.runSync(tree));
  return letter.test(text) ? detectTextDirection(text) : undefined;
}

function DefaultStreamdownBlock(props: BlockProps) {
  return <Block {...props} />;
}

// Streamdown's streaming mode detects a block's direction from its source,
// tags included (detectTextDirection strips markdown, not HTML), so a short
// sentence with a citation read left to right (#6229).
function createDirectionAwareBlock(BlockComponent: StreamdownBlockComponent) {
  function DirectionAwareBlock(props: BlockProps) {
    const tree = tableDirectiveParser.parse(props.content);
    writeTableDirectiveText(tree);
    return <BlockComponent {...props} dir={textDirection(tree)} />;
  }

  DirectionAwareBlock.displayName = 'DirectionAwareBlock';
  return DirectionAwareBlock;
}

function createTablePanelNode(
  table: Table,
  directive?: LeafDirective,
): TablePanelNode {
  const title = directive && directiveAttribute(directive, 'title');
  const description = directive && directiveAttribute(directive, 'description');
  const hProperties = {
    ...(title !== undefined && title !== '' ? { title } : {}),
    ...(description !== undefined && description !== '' ? { description } : {}),
  };

  return {
    type: 'tablePanel',
    data: {
      hName: tablePanelTag,
      ...(Object.keys(hProperties).length > 0 ? { hProperties } : {}),
    },
    children: [table],
  };
}

function tablePanelRemarkPlugin() {
  return (tree: Root) => {
    visit(tree, 'table', (table, index, parent) => {
      if (index === undefined || !parent) return;

      const directive = tableDirectiveBefore(parent.children, index);
      const panelIndex = directive ? index - 1 : index;
      const replacedNodeCount = directive ? 2 : 1;

      parent.children.splice(
        panelIndex,
        replacedNodeCount,
        createTablePanelNode(table, directive),
      );

      return [SKIP, panelIndex + 1];
    });
  };
}

const defaultTablePanelRemarkPlugins: NonNullable<
  TablePanelStreamdownProps['remarkPlugins']
> = [
  ...Object.values(defaultRemarkPlugins),
  remarkDirective,
  tablePanelRemarkPlugin,
];

// Streamdown 2.8.1's sanitize schema (its defaultRehypePlugins.sanitize),
// with data: added to src, so an answer's inline base64 image renders as in
// the Codex desktop app. Harden still admits only data:image/, and
// MarkdownImage only the raster types.
function isSanitizeSchema(value: unknown): value is SanitizeSchema {
  return typeof value === 'object' && value !== null;
}

// Streamdown's own schema, read from its default sanitize plugin, so its
// protocols and attributes stay streamdown's; an image src may also be data:.
const streamdownSanitize = defaultRehypePlugins.sanitize;
const streamdownSchema: unknown = Array.isArray(streamdownSanitize)
  ? streamdownSanitize[1]
  : undefined;
if (!isSanitizeSchema(streamdownSchema)) {
  throw new Error("streamdown's default sanitize plugin carries no schema");
}
const answerSanitizeSchema: SanitizeSchema = {
  ...streamdownSchema,
  protocols: {
    ...streamdownSchema.protocols,
    src: [...(streamdownSchema.protocols?.src ?? []), 'data'],
  },
};

// Streamdown adds allowedTags to its schema only while rehypePlugins is its
// own default, so these plugins add them as streamdown does.
function sanitizedRehypePlugins(
  allowedTags: AllowedTags,
): NonNullable<TablePanelStreamdownProps['rehypePlugins']> {
  const schema: SanitizeSchema = {
    ...answerSanitizeSchema,
    tagNames: [
      ...(answerSanitizeSchema.tagNames ?? []),
      ...Object.keys(allowedTags),
    ],
    attributes: { ...answerSanitizeSchema.attributes, ...allowedTags },
  };
  return Object.values({
    ...defaultRehypePlugins,
    sanitize: [rehypeSanitize, schema],
  });
}

interface MarkdownTableContextValue {
  actions: React.ReactNode;
  controls: TablePanelStreamdownProps['controls'];
}

const MarkdownTableContext = React.createContext<MarkdownTableContextValue>({
  actions: null,
  controls: true,
});

function isTableActionEnabled(
  controls: TablePanelStreamdownProps['controls'],
  action: 'copy' | 'download',
) {
  if (controls === false) return false;
  if (controls === true || controls === undefined) return true;

  const tableControls = controls.table;
  if (tableControls === false) return false;
  if (tableControls === true || tableControls === undefined) return true;
  return tableControls[action] !== false;
}

function withoutBuiltInTableControls(
  controls: TablePanelStreamdownProps['controls'],
): NonNullable<TablePanelStreamdownProps['controls']> {
  if (controls === false) return false;
  if (controls === true || controls === undefined) return { table: false };
  return { ...controls, table: false };
}

interface MarkdownTablePanelProps extends ExtraProps {
  children?: React.ReactNode;
  className?: string;
  title?: string;
  description?: string;
}

function MarkdownTablePanel({
  children,
  className,
  title,
  description,
}: MarkdownTablePanelProps) {
  const { actions, controls } = React.use(MarkdownTableContext);
  const showCopy = isTableActionEnabled(controls, 'copy');
  const showDownload = isTableActionEnabled(controls, 'download');
  const hasTitle = title !== undefined && title !== '';
  const hasDescription = description !== undefined && description !== '';
  const hasMetadata = hasTitle || hasDescription;
  const hasActions = Boolean(showCopy || showDownload || actions);

  const hasTable = Boolean(children);

  if (!hasTable) return null;

  return (
    <TablePanel
      data-streamdown="table-wrapper"
      className={cn('my-4', className)}
    >
      {(hasMetadata || hasActions) && (
        <TablePanel.Header className={cn(!hasMetadata && 'justify-end')}>
          {hasMetadata && (
            <TablePanel.Heading>
              {hasTitle && <TablePanel.Title>{title}</TablePanel.Title>}
              {hasDescription && (
                <TablePanel.Description className={cn(hasTitle && 'mt-1')}>
                  {description}
                </TablePanel.Description>
              )}
            </TablePanel.Heading>
          )}
          {hasActions && (
            <TablePanel.Actions>
              {showCopy && (
                <TableCopyDropdown className={tableActionClassName} />
              )}
              {showDownload && (
                <TableDownloadDropdown className={tableActionClassName} />
              )}
              {actions}
            </TablePanel.Actions>
          )}
        </TablePanel.Header>
      )}
      <TablePanel.Content
        className={cn(
          'overflow-hidden',
          '[&>[data-streamdown=table-wrapper]]:m-0 [&>[data-streamdown=table-wrapper]]:gap-0 [&>[data-streamdown=table-wrapper]]:rounded-none [&>[data-streamdown=table-wrapper]]:border-0 [&>[data-streamdown=table-wrapper]]:bg-transparent [&>[data-streamdown=table-wrapper]]:p-0',
          '[&>[data-streamdown=table-wrapper]>div:last-child]:rounded-none [&>[data-streamdown=table-wrapper]>div:last-child]:border-0',
          '[&_[data-streamdown=table]]:tabular-nums',
          '[&_[data-streamdown=table-header]]:bg-muted/30',
          '[&_[data-streamdown=table-header-cell]]:text-muted-foreground [&_[data-streamdown=table-header-cell]]:text-xs [&_[data-streamdown=table-header-cell]]:font-medium',
          '[&_[data-streamdown=table-cell]]:py-2',
          '[&_[data-streamdown=table-row]]:hover:bg-muted/30',
        )}
      >
        {children}
      </TablePanel.Content>
    </TablePanel>
  );
}

export function TablePanelStreamdown({
  allowedTags,
  BlockComponent,
  children,
  components,
  controls,
  dir,
  imageUrlCheck,
  mode,
  rehypePlugins,
  remarkPlugins,
  tableActions,
  translations,
  ...props
}: TablePanelStreamdownProps) {
  const markdown = useGenaiMarkdown();
  const tablePanelPlugins = useMemo(() => {
    if (!remarkPlugins) {
      return defaultTablePanelRemarkPlugins;
    }
    return [...remarkPlugins, remarkDirective, tablePanelRemarkPlugin];
  }, [remarkPlugins]);

  const tablePanelAllowedTags = useMemo<AllowedTags>(
    () => ({
      ...allowedTags,
      [tablePanelTag]: tablePanelAttributes,
    }),
    [allowedTags],
  );

  const tablePanelRehypePlugins = useMemo(
    () => rehypePlugins ?? sanitizedRehypePlugins(tablePanelAllowedTags),
    [rehypePlugins, tablePanelAllowedTags],
  );

  const tablePanelComponents = useMemo(
    () => ({
      img: MarkdownImage,
      p: MarkdownParagraph,
      ...components,
      [tablePanelTag]: MarkdownTablePanel,
    }),
    [components],
  );

  const tableContext = useMemo<MarkdownTableContextValue>(
    () => ({ actions: tableActions, controls }),
    [controls, tableActions],
  );

  const tablePanelBlockComponent = useMemo(() => {
    if (dir !== 'auto' || mode === 'static') return BlockComponent;
    return createDirectionAwareBlock(BlockComponent ?? DefaultStreamdownBlock);
  }, [BlockComponent, dir, mode]);

  const streamdownDirection = useMemo(() => {
    if (dir !== 'auto' || mode !== 'static' || typeof children !== 'string') {
      return dir;
    }
    const tree = tableDirectiveParser.parse(children);
    return writeTableDirectiveText(tree) ? textDirection(tree) : dir;
  }, [children, dir, mode]);

  return (
    <ImageUrlCheckContext value={imageUrlCheck}>
      <MarkdownTableContext value={tableContext}>
        <Streamdown
          allowedTags={tablePanelAllowedTags}
          BlockComponent={tablePanelBlockComponent}
          components={tablePanelComponents}
          controls={withoutBuiltInTableControls(controls)}
          dir={streamdownDirection}
          mode={mode}
          parseMarkdownIntoBlocksFn={parseMarkdownWithTableDirectives}
          rehypePlugins={tablePanelRehypePlugins}
          remarkPlugins={tablePanelPlugins}
          translations={{ ...markdown, ...translations }}
          {...props}
        >
          {normalizeStreamdownChildren(
            children,
            Object.keys(tablePanelAllowedTags),
          )}
        </Streamdown>
      </MarkdownTableContext>
    </ImageUrlCheckContext>
  );
}
