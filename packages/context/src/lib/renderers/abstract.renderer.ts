import pluralize from 'pluralize';
import { titlecase } from 'stringcase';

import {
  type ContextFragment,
  type FragmentData,
  type FragmentObject,
  getFragmentData,
  isFragment,
  isFragmentObject,
  isVerbatimFragment,
} from '../fragments.ts';

/**
 * Render context passed through the template method.
 */
export interface RenderContext {
  depth: number;
  path: string[];
}

/**
 * Options for renderers.
 */
export interface RendererOptions {
  /**
   * When true, fragments with the same name are grouped under a pluralized parent tag.
   * e.g., multiple <hint> become <hints><hint>...</hint><hint>...</hint></hints>
   */
  groupFragments?: boolean;
}

/**
 * One entry of a rendered list: an item, or with groupFragments the
 * fragments that share a name.
 */
export type ListEntry =
  { item: FragmentData } | { name: string; members: ContextFragment[] };

/** By shape only, as isFragmentObject: the renderer reads each item. */
function isFragmentList(value: unknown): value is FragmentData[] {
  return Array.isArray(value);
}

/**
 * The text of a value that is no fragment, list or plain object. A value that
 * no resolver loaded (a function, a promise, an iterable) prints as its own
 * `toString` says, such as `[object Promise]`.
 */
function printLeaf(value: unknown): string {
  return String(value);
}

/**
 * Base renderer implementing the Template Method pattern.
 * Subclasses implement the specific formatting hooks.
 */
export abstract class ContextRenderer {
  protected options: RendererOptions;

  constructor(options: RendererOptions = {}) {
    this.options = options;
  }

  abstract render(fragments: ContextFragment[]): string;

  /**
   * Check if data is a primitive (string, number, boolean).
   */
  protected isPrimitive(data: FragmentData): data is string | number | boolean {
    return (
      typeof data === 'string' ||
      typeof data === 'number' ||
      typeof data === 'boolean'
    );
  }

  /**
   * A list's entries in written order. With groupFragments, the fragments
   * that share a name become one group at the place of the first of them.
   */
  protected listEntries(items: FragmentData[]): ListEntry[] {
    if (!this.options.groupFragments) {
      return items.map((item) => ({ item }));
    }
    const groups = new Map<string, ContextFragment[]>();
    const entries: ListEntry[] = [];
    for (const item of items) {
      if (!isFragment(item)) {
        entries.push({ item });
        continue;
      }
      const members = groups.get(item.name);
      if (members) {
        members.push(item);
        continue;
      }
      const group = { name: item.name, members: [item] };
      groups.set(item.name, group.members);
      entries.push(group);
    }
    return entries;
  }

  /**
   * Remove null/undefined from fragments and fragment data recursively.
   * This protects renderers from nullish values and ensures they are ignored
   * consistently across all output formats.
   */
  protected sanitizeFragments(fragments: ContextFragment[]): ContextFragment[] {
    const sanitized: ContextFragment[] = [];
    for (const fragment of fragments) {
      const cleaned = this.sanitizeFragment(fragment, new WeakSet<object>());
      if (cleaned) {
        sanitized.push(cleaned);
      }
    }
    return sanitized;
  }

  protected sanitizeFragment(
    fragment: ContextFragment,
    seen: WeakSet<object>,
  ): ContextFragment | null {
    const data = this.sanitizeData(getFragmentData(fragment), seen, fragment);
    if (data == null) {
      return null;
    }
    return {
      ...fragment,
      data,
    };
  }

  protected sanitizeData(
    data: FragmentData,
    seen: WeakSet<object>,
    owner: ContextFragment,
  ): FragmentData | undefined {
    if (data == null) {
      return undefined;
    }

    if (isFragment(data)) {
      if (isVerbatimFragment(data)) {
        throw new Error(
          `A verbatim fragment renders only at the top level, but one is nested in "${owner.name}"`,
        );
      }
      return this.sanitizeFragment(data, seen) ?? undefined;
    }

    if (Array.isArray(data)) {
      if (seen.has(data)) {
        return undefined;
      }
      seen.add(data);

      const cleaned: FragmentData[] = [];
      for (const item of data) {
        const sanitizedItem = this.sanitizeData(item, seen, owner);
        if (sanitizedItem != null) {
          cleaned.push(sanitizedItem);
        }
      }
      return cleaned;
    }

    if (isFragmentObject(data)) {
      if (seen.has(data)) {
        return undefined;
      }
      seen.add(data);

      const cleaned: FragmentObject = {};
      for (const [key, value] of Object.entries(data)) {
        const sanitizedValue = this.sanitizeData(value, seen, owner);
        if (sanitizedValue != null) {
          cleaned[key] = sanitizedValue;
        }
      }
      return cleaned;
    }

    return data;
  }

  /**
   * Template method - dispatches value to appropriate handler.
   */
  protected renderValue(
    key: string,
    value: unknown,
    ctx: RenderContext,
  ): string {
    if (value == null) {
      return '';
    }
    if (isFragment(value)) {
      return this.renderFragment(value, ctx);
    }
    if (isFragmentList(value)) {
      return this.renderArray(key, value, ctx);
    }
    if (isFragmentObject(value)) {
      return this.renderObject(key, value, ctx);
    }
    return this.renderPrimitive(key, printLeaf(value), ctx);
  }

  /**
   * Render a nested fragment - subclasses implement this.
   */
  protected abstract renderFragment(
    fragment: ContextFragment,
    ctx: RenderContext,
  ): string;

  /**
   * Render all entries of an object.
   */
  protected renderEntries(data: FragmentObject, ctx: RenderContext): string[] {
    return Object.entries(data)
      .map(([key, value]) => this.renderValue(key, value, ctx))
      .filter(Boolean);
  }

  // Hooks - subclasses implement these
  protected abstract renderPrimitive(
    key: string,
    value: string,
    ctx: RenderContext,
  ): string;
  protected abstract renderArray(
    key: string,
    items: FragmentData[],
    ctx: RenderContext,
  ): string;
  protected abstract renderObject(
    key: string,
    obj: FragmentObject,
    ctx: RenderContext,
  ): string;
}

/**
 * Renders context fragments as XML.
 */
export class XmlRenderer extends ContextRenderer {
  render(fragments: ContextFragment[]): string {
    return this.sanitizeFragments(fragments)
      .map((f) =>
        isVerbatimFragment(f)
          ? f.data
          : this.renderFragment(f, { depth: 0, path: [] }),
      )
      .filter(Boolean)
      .join('\n');
  }

  protected renderFragment(
    fragment: ContextFragment,
    ctx: RenderContext,
  ): string {
    const data = getFragmentData(fragment);
    if (this.isPrimitive(data)) {
      return this.#leaf(fragment.name, String(data), ctx.depth);
    }
    if (isFragment(data)) {
      const child = this.renderFragment(data, { ...ctx, depth: ctx.depth + 1 });
      return this.#wrapIndented(fragment.name, [child], ctx.depth);
    }
    if (Array.isArray(data)) {
      return this.renderArray(fragment.name, data, ctx);
    }
    if (isFragmentObject(data)) {
      return this.renderObject(fragment.name, data, ctx);
    }
    return '';
  }

  protected renderPrimitive(
    key: string,
    value: string,
    ctx: RenderContext,
  ): string {
    return this.#leaf(key, value, ctx.depth);
  }

  protected renderArray(
    key: string,
    items: FragmentData[],
    ctx: RenderContext,
  ): string {
    const itemTag = pluralize.singular(key);
    const itemCtx = { ...ctx, depth: ctx.depth + 1 };
    const children = this.listEntries(items).map((entry) =>
      'item' in entry
        ? this.renderValue(itemTag, entry.item, itemCtx)
        : this.#wrapIndented(
            pluralize.plural(entry.name),
            entry.members.map((member) =>
              this.renderFragment(member, { ...ctx, depth: ctx.depth + 2 }),
            ),
            itemCtx.depth,
          ),
    );
    return this.#wrapIndented(key, children, ctx.depth);
  }

  protected renderObject(
    key: string,
    obj: FragmentObject,
    ctx: RenderContext,
  ): string {
    const children = this.renderEntries(obj, { ...ctx, depth: ctx.depth + 1 });
    return this.#wrapIndented(key, children, ctx.depth);
  }

  #escape(value: string): string {
    return value
      .replaceAll(/&/g, '&amp;')
      .replaceAll(/</g, '&lt;')
      .replaceAll(/>/g, '&gt;')
      .replaceAll(/"/g, '&quot;')
      .replaceAll(/'/g, '&apos;');
  }

  #indent(text: string, spaces: number): string {
    if (!text.trim()) {
      return '';
    }
    const padding = ' '.repeat(spaces);
    return text
      .split('\n')
      .map((line) => (line.length ? padding + line : padding))
      .join('\n');
  }

  #leaf(tag: string, value: string, depth: number): string {
    const safe = this.#escape(value);
    const pad = '  '.repeat(depth);
    if (safe.includes('\n')) {
      return `${pad}<${tag}>\n${this.#indent(safe, (depth + 1) * 2)}\n${pad}</${tag}>`;
    }
    return `${pad}<${tag}>${safe}</${tag}>`;
  }

  #wrapIndented(tag: string, children: string[], depth: number): string {
    const content = children.filter(Boolean).join('\n');
    if (!content) {
      return '';
    }
    const pad = '  '.repeat(depth);
    return `${pad}<${tag}>\n${content}\n${pad}</${tag}>`;
  }
}

/**
 * Renders context fragments as Markdown.
 */
export class MarkdownRenderer extends ContextRenderer {
  render(fragments: ContextFragment[]): string {
    return this.sanitizeFragments(fragments)
      .map((f) => {
        if (isVerbatimFragment(f)) {
          return f.data;
        }
        const title = `## ${titlecase(f.name)}`;
        const data = getFragmentData(f);
        if (this.isPrimitive(data)) {
          return `${title}\n${String(data)}`;
        }
        if (Array.isArray(data)) {
          return `${title}\n${this.#renderList(f.name, data, 0).join('\n')}`;
        }
        if (isFragment(data)) {
          return `${title}\n${this.renderFragment(data, { depth: 0, path: [] })}`;
        }
        if (isFragmentObject(data)) {
          return `${title}\n${this.renderEntries(data, { depth: 0, path: [] }).join('\n')}`;
        }
        return `${title}\n`;
      })
      .join('\n\n');
  }

  #renderList(key: string, items: FragmentData[], depth: number): string[] {
    const itemKey = pluralize.singular(key);
    return this.listEntries(items).flatMap((entry) =>
      'item' in entry
        ? [this.#listItem(itemKey, entry.item, depth)]
        : [
            `${this.#pad(depth)}- **${titlecase(pluralize.plural(entry.name))}**:`,
            ...entry.members.map((member) =>
              this.renderFragment(member, { depth: depth + 1, path: [] }),
            ),
          ],
    );
  }

  #listItem(itemKey: string, item: FragmentData, depth: number): string {
    if (this.isPrimitive(item)) {
      return `${this.#pad(depth)}- ${String(item)}`;
    }
    return this.renderValue(itemKey, item, { depth, path: [] });
  }

  #pad(depth: number): string {
    return '  '.repeat(depth);
  }

  #leaf(key: string, value: string, depth: number): string {
    return `${this.#pad(depth)}- **${key}**: ${value}`;
  }

  protected renderFragment(
    fragment: ContextFragment,
    ctx: RenderContext,
  ): string {
    const data = getFragmentData(fragment);
    const header = `${this.#pad(ctx.depth)}- **${fragment.name}**:`;
    if (this.isPrimitive(data)) {
      return `${header} ${String(data)}`;
    }
    if (isFragment(data)) {
      const child = this.renderFragment(data, { ...ctx, depth: ctx.depth + 1 });
      return [header, child].join('\n');
    }
    if (Array.isArray(data)) {
      return this.renderArray(fragment.name, data, ctx);
    }
    if (isFragmentObject(data)) {
      return this.renderObject(fragment.name, data, ctx);
    }
    return header;
  }

  protected renderPrimitive(
    key: string,
    value: string,
    ctx: RenderContext,
  ): string {
    return this.#leaf(key, value, ctx.depth);
  }

  protected renderArray(
    key: string,
    items: FragmentData[],
    ctx: RenderContext,
  ): string {
    const header = `${this.#pad(ctx.depth)}- **${key}**:`;
    return [header, ...this.#renderList(key, items, ctx.depth + 1)].join('\n');
  }

  protected renderObject(
    key: string,
    obj: FragmentObject,
    ctx: RenderContext,
  ): string {
    const header = `${this.#pad(ctx.depth)}- **${key}**:`;
    const children = this.renderEntries(obj, {
      ...ctx,
      depth: ctx.depth + 1,
    }).join('\n');
    return [header, children].join('\n');
  }
}

/**
 * Renders context fragments as TOML.
 */
export class TomlRenderer extends ContextRenderer {
  render(fragments: ContextFragment[]): string {
    return this.sanitizeFragments(fragments)
      .map((it) =>
        isVerbatimFragment(it)
          ? it.data
          : this.renderFragment(it, { depth: 0, path: [] }).trimStart(),
      )
      .join('\n\n');
  }

  /**
   * Override renderValue to preserve type information for TOML formatting.
   */
  protected override renderValue(
    key: string,
    value: unknown,
    ctx: RenderContext,
  ): string {
    if (value == null) {
      return '';
    }
    if (isFragment(value)) {
      return this.renderFragment(value, ctx);
    }
    if (isFragmentList(value)) {
      return this.renderArray(key, value, ctx);
    }
    if (isFragmentObject(value)) {
      return this.renderObject(key, value, ctx);
    }
    return `${key} = ${this.#formatValue(value)}`;
  }

  protected renderPrimitive(key: string, value: string): string {
    return `${key} = ${this.#formatValue(value)}`;
  }

  /**
   * A list of plain values is an inline array. Any other list is an array of
   * tables, one `[[path]]` table per item.
   */
  protected renderArray(
    key: string,
    items: FragmentData[],
    ctx: RenderContext,
  ): string {
    if (items.every((item) => this.#isInline(item))) {
      return `${key} = ${this.#formatValue(items)}`;
    }
    const path = [...ctx.path, key];
    const itemKey = pluralize.singular(key);
    const itemCtx = { ...ctx, path };
    return items
      .map((item) =>
        [
          '',
          `[[${path.join('.')}]]`,
          isFragmentObject(item)
            ? this.renderEntries(item, itemCtx).join('\n')
            : this.renderValue(itemKey, item, itemCtx),
        ].join('\n'),
      )
      .join('\n');
  }

  protected renderObject(
    key: string,
    obj: FragmentObject,
    ctx: RenderContext,
  ): string {
    const path = [...ctx.path, key];
    const entries = this.renderEntries(obj, { ...ctx, path });
    return ['', `[${path.join('.')}]`, ...entries].join('\n');
  }

  protected renderFragment(
    fragment: ContextFragment,
    ctx: RenderContext,
  ): string {
    const data = getFragmentData(fragment);
    if (isFragment(data)) {
      const path = [...ctx.path, fragment.name];
      return [
        '',
        `[${path.join('.')}]`,
        this.renderFragment(data, { ...ctx, path }),
      ].join('\n');
    }
    return this.renderValue(fragment.name, data, ctx);
  }

  #isInline(value: FragmentData): boolean {
    return (
      this.isPrimitive(value) ||
      (Array.isArray(value) && value.every((item) => this.#isInline(item)))
    );
  }

  static readonly #shortEscapes: Record<string, string> = {
    '\b': '\\b',
    '\t': '\\t',
    '\n': '\\n',
    '\f': '\\f',
    '\r': '\\r',
    '"': '\\"',
    '\\': '\\\\',
  };

  #escape(value: string): string {
    return value.replace(
      /[\p{Cc}"\\]/gu,
      (char) =>
        TomlRenderer.#shortEscapes[char] ??
        `\\u${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`,
    );
  }

  #formatValue(value: unknown): string {
    if (typeof value === 'string') {
      return `"${this.#escape(value)}"`;
    }
    if (typeof value === 'boolean' || typeof value === 'number') {
      return String(value);
    }
    if (Array.isArray(value)) {
      return `[${value.map((item) => this.#formatValue(item)).join(', ')}]`;
    }
    return `"${String(value)}"`;
  }
}

/**
 * Renders context fragments as TOON (Token-Oriented Object Notation).
 * TOON is a compact, token-efficient format for LLM prompts that combines
 * YAML-like indentation with CSV-like tabular arrays.
 */
export class ToonRenderer extends ContextRenderer {
  render(fragments: ContextFragment[]): string {
    const sanitized = this.sanitizeFragments(fragments);
    return sanitized
      .map((f) => this.#renderTopLevel(f))
      .filter(Boolean)
      .join('\n');
  }

  #renderTopLevel(fragment: ContextFragment): string {
    if (isVerbatimFragment(fragment)) {
      return fragment.data;
    }
    const data = getFragmentData(fragment);
    if (this.isPrimitive(data)) {
      return `${fragment.name}: ${this.#formatValue(data)}`;
    }
    if (Array.isArray(data)) {
      return this.#renderArrayField(fragment.name, data, 0);
    }
    if (isFragment(data)) {
      const child = this.renderFragment(data, { depth: 1, path: [] });
      return `${fragment.name}:\n${child}`;
    }
    if (isFragmentObject(data)) {
      const entries = this.#renderObjectEntries(data, 1);
      if (!entries) {
        return `${fragment.name}:`;
      }
      return `${fragment.name}:\n${entries}`;
    }
    return `${fragment.name}:`;
  }

  #renderArrayField(key: string, items: FragmentData[], depth: number): string {
    const filtered = items.filter((item) => item != null);
    if (filtered.length === 0) {
      return `${this.#pad(depth)}${key}[0]:`;
    }

    // Check for ContextFragment items
    const fragmentItems = filtered.filter(isFragment);
    if (fragmentItems.length > 0) {
      return this.#renderMixedArray(key, filtered, depth);
    }

    // Check if all items are primitives
    if (filtered.every((item) => this.#isPrimitiveValue(item))) {
      return this.#renderPrimitiveArray(key, filtered, depth);
    }

    // Check if tabular (uniform objects with primitive values)
    if (this.#isTabularArray(filtered)) {
      return this.#renderTabularArray(key, filtered, depth);
    }

    // Mixed array
    return this.#renderMixedArray(key, filtered, depth);
  }

  #isPrimitiveValue(value: unknown): boolean {
    return (
      typeof value === 'string' ||
      typeof value === 'number' ||
      typeof value === 'boolean'
    );
  }

  #isTabularArray(items: FragmentData[]): items is FragmentObject[] {
    if (items.length === 0) return false;

    // All items must be objects (not arrays, not primitives, not fragments)
    const objects = items.filter(isFragmentObject);
    if (objects.length !== items.length) return false;

    // Determine if there is at least one shared field across all rows.
    // We treat null/undefined/missing as "empty" cells, but we still require
    // a non-empty key intersection so non-uniform objects are not
    // forced into a tabular shape.
    let intersection = new Set<string>(Object.keys(objects[0]));
    for (const obj of objects) {
      const keys = new Set(Object.keys(obj));
      intersection = intersection.intersection(keys);

      for (const value of Object.values(obj)) {
        if (value == null) continue;
        if (!this.#isPrimitiveValue(value)) {
          return false;
        }
      }
    }

    return intersection.size > 0;
  }

  #renderPrimitiveArray(
    key: string,
    items: FragmentData[],
    depth: number,
  ): string {
    const values = items.map((item) => this.#formatValue(item)).join(',');
    return `${this.#pad(depth)}${key}[${items.length}]: ${values}`;
  }

  #renderTabularArray(
    key: string,
    items: FragmentObject[],
    depth: number,
  ): string {
    if (items.length === 0) {
      return `${this.#pad(depth)}${key}[0]:`;
    }

    const fields = Array.from(
      new Set(items.flatMap((obj) => Object.keys(obj))),
    );
    const header = `${this.#pad(depth)}${key}[${items.length}]{${fields.join(',')}}:`;

    const rows = items.map((obj) => {
      const values = fields.map((f) => {
        const value = obj[f];
        if (value == null) return '';
        return this.#formatValue(value);
      });
      return `${this.#pad(depth + 1)}${values.join(',')}`;
    });

    return [header, ...rows].join('\n');
  }

  #renderMixedArray(key: string, items: FragmentData[], depth: number): string {
    const header = `${this.#pad(depth)}${key}[${items.length}]:`;
    const lines = items.map((item) => this.#renderListItem(item, depth + 1));
    return [header, ...lines].join('\n');
  }

  #renderListItem(item: FragmentData, depth: number): string {
    if (this.#isPrimitiveValue(item)) {
      return `${this.#pad(depth)}- ${this.#formatValue(item)}`;
    }
    if (isFragment(item)) {
      const rendered = this.renderFragment(item, {
        depth: depth + 1,
        path: [],
      });
      return `${this.#pad(depth)}- ${rendered.trimStart()}`;
    }
    if (Array.isArray(item)) {
      // Nested array
      const content = this.#renderArrayField('', item, depth + 1);
      return `${this.#pad(depth)}-${content.trimStart()}`;
    }
    if (isFragmentObject(item)) {
      // Object in list
      const entries = this.#renderObjectEntries(item, depth + 1);
      if (!entries) {
        return `${this.#pad(depth)}-`;
      }
      // First line on same line as hyphen
      const lines = entries.split('\n');
      const first = lines[0].trimStart();
      const rest = lines.slice(1).join('\n');
      return rest
        ? `${this.#pad(depth)}- ${first}\n${rest}`
        : `${this.#pad(depth)}- ${first}`;
    }
    return `${this.#pad(depth)}- ${this.#formatValue(item)}`;
  }

  #renderObjectEntries(obj: FragmentObject, depth: number): string {
    const lines: string[] = [];
    for (const [key, value] of Object.entries(obj)) {
      if (value == null) continue;

      if (this.#isPrimitiveValue(value)) {
        lines.push(`${this.#pad(depth)}${key}: ${this.#formatValue(value)}`);
      } else if (Array.isArray(value)) {
        lines.push(this.#renderArrayField(key, value, depth));
      } else if (isFragmentObject(value)) {
        const nested = this.#renderObjectEntries(value, depth + 1);
        if (nested) {
          lines.push(`${this.#pad(depth)}${key}:\n${nested}`);
        } else {
          lines.push(`${this.#pad(depth)}${key}:`);
        }
      }
    }
    return lines.join('\n');
  }

  protected renderFragment(
    fragment: ContextFragment,
    ctx: RenderContext,
  ): string {
    const data = getFragmentData(fragment);
    if (this.isPrimitive(data)) {
      return `${this.#pad(ctx.depth)}${fragment.name}: ${this.#formatValue(data)}`;
    }
    if (isFragment(data)) {
      const child = this.renderFragment(data, {
        ...ctx,
        depth: ctx.depth + 1,
      });
      return `${this.#pad(ctx.depth)}${fragment.name}:\n${child}`;
    }
    if (Array.isArray(data)) {
      return this.#renderArrayField(fragment.name, data, ctx.depth);
    }
    if (isFragmentObject(data)) {
      const entries = this.#renderObjectEntries(data, ctx.depth + 1);
      if (!entries) {
        return `${this.#pad(ctx.depth)}${fragment.name}:`;
      }
      return `${this.#pad(ctx.depth)}${fragment.name}:\n${entries}`;
    }
    return `${this.#pad(ctx.depth)}${fragment.name}:`;
  }

  protected renderPrimitive(
    key: string,
    value: string,
    ctx: RenderContext,
  ): string {
    return `${this.#pad(ctx.depth)}${key}: ${this.#formatValue(value)}`;
  }

  protected renderArray(
    key: string,
    items: FragmentData[],
    ctx: RenderContext,
  ): string {
    return this.#renderArrayField(key, items, ctx.depth);
  }

  protected renderObject(
    key: string,
    obj: FragmentObject,
    ctx: RenderContext,
  ): string {
    const entries = this.#renderObjectEntries(obj, ctx.depth + 1);
    if (!entries) {
      return `${this.#pad(ctx.depth)}${key}:`;
    }
    return `${this.#pad(ctx.depth)}${key}:\n${entries}`;
  }

  #pad(depth: number): string {
    return '  '.repeat(depth);
  }

  #needsQuoting(value: string): boolean {
    if (value === '') return true;
    if (value !== value.trim()) return true;
    if (['true', 'false', 'null'].includes(value.toLowerCase())) return true;
    if (/^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value)) return true;
    if (/[:\\"'[\]{}|,\t\n\r]/.test(value)) return true;
    if (value.startsWith('-')) return true;
    return false;
  }

  #escape(value: string): string {
    return value
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/\n/g, '\\n')
      .replace(/\r/g, '\\r')
      .replace(/\t/g, '\\t');
  }

  #canonicalizeNumber(n: number): string {
    if (!Number.isFinite(n)) return 'null';
    if (Object.is(n, -0)) return '0';
    return String(n);
  }

  #formatValue(value: unknown): string {
    if (value === null) return 'null';
    if (typeof value === 'boolean') return String(value);
    if (typeof value === 'number') return this.#canonicalizeNumber(value);
    if (typeof value === 'string') {
      if (this.#needsQuoting(value)) {
        return `"${this.#escape(value)}"`;
      }
      return value;
    }
    // Fallback for objects/arrays in primitive context
    return `"${this.#escape(JSON.stringify(value))}"`;
  }
}
