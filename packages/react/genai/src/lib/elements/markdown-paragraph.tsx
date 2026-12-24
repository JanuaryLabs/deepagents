import type { Element } from 'hast';
import React from 'react';

// The tags streamdown draws as inline content: HTML's phrasing content, less
// img, which streamdown wraps in block <div>s.
const INLINE_TAGS = new Set([
  'a',
  'abbr',
  'b',
  'bdi',
  'bdo',
  'br',
  'cite',
  'code',
  'data',
  'del',
  'dfn',
  'em',
  'i',
  'ins',
  'kbd',
  'mark',
  'q',
  's',
  'samp',
  'small',
  'span',
  'strong',
  'sub',
  'sup',
  'time',
  'u',
  'var',
  'wbr',
]);

// A component stands for the tag in the hast node streamdown passes it. An
// interactive element's own tag is not phrasing, so it counts as a block
// unless the normalizer placed it inline, inside a bare <span>.
function isBlock(child: React.ReactNode): boolean {
  if (!React.isValidElement<{ node?: { tagName?: string } }>(child))
    return false;
  const tag =
    typeof child.type === 'string' ? child.type : child.props.node?.tagName;
  return tag === undefined || !INLINE_TAGS.has(tag);
}

// A paragraph whose one child, blank text aside, is <strong>: a bold line on
// its own, such as **Dose adjustments**. Only the parsed node's shape counts,
// never its words, so **Apixaban** (plain text) is not one.
function isStrongOnly(node: Element | undefined): boolean {
  const worded = (node?.children ?? []).filter(
    (child) => !(child.type === 'text' && child.value.trim() === ''),
  );
  const only = worded.length === 1 ? worded.at(0) : undefined;
  return only?.type === 'element' && only.tagName === 'strong';
}

/** The nodes React draws for `children`, nested lists opened and empty ones left out. */
function* drawnNodes(children: React.ReactNode): Generator<React.ReactNode> {
  if (
    children === null ||
    children === undefined ||
    typeof children === 'boolean'
  ) {
    return;
  }
  if (typeof children === 'object' && Symbol.iterator in children) {
    for (const child of children) yield* drawnNodes(child);
    return;
  }
  yield children;
}

// A block inside a <p> is invalid HTML, so a paragraph that holds one becomes
// a <div>, and one that holds only blocks keeps no wrapper. A bold-only
// paragraph carries data-strong-only, which styles.css spaces as a lead line.
export function MarkdownParagraph({
  children,
  dir,
  node,
}: {
  children?: React.ReactNode;
  dir?: string;
  node?: Element;
}) {
  const drawn = [...drawnNodes(children)];

  if (!drawn.some(isBlock)) {
    return (
      <p dir={dir} data-strong-only={isStrongOnly(node) ? '' : undefined}>
        {children}
      </p>
    );
  }

  if (drawn.every(isBlock)) {
    return children;
  }

  return <div dir={dir}>{children}</div>;
}
