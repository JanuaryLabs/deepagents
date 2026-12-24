import { describe, it } from '@zukhruf/parameterized-test';
import assert from 'node:assert/strict';

import {
  McpDuplicatePrimitiveError,
  McpServerPrimitives,
  McpServerPrompt,
  McpServerResource,
  McpServerTool,
} from '@deepagents/mcp-server';

type SignedInContext = { email: string };

const signedIn = (context: SignedInContext): context is SignedInContext =>
  context.email.includes('@');

describe('duplicate primitives', () => {
  it('refuses two tools with one name when the set is built', () => {
    type Context = { role: 'staff' | 'guest' };
    type StaffContext = { role: 'staff' };
    type GuestContext = { role: 'guest' };
    const staff = (context: Context): context is StaffContext =>
      context.role === 'staff';
    const guest = (context: Context): context is GuestContext =>
      context.role === 'guest';
    const first = new McpServerTool({
      name: 'find_ticket',
      access: staff,
      handler: () => ({ content: [{ type: 'text', text: 'first' }] }),
    });
    const second = new McpServerTool({
      name: 'find_ticket',
      access: guest,
      handler: () => ({ content: [{ type: 'text', text: 'second' }] }),
    });
    const other = new McpServerTool({
      name: 'close_ticket',
      access: staff,
      handler: () => ({ content: [{ type: 'text', text: 'other' }] }),
    });

    assert.throws(
      () => new McpServerPrimitives([first, other, second]),
      (error) => {
        assert.ok(error instanceof McpDuplicatePrimitiveError);
        assert.equal(error.name, 'McpDuplicatePrimitiveError');
        assert.match(error.message, /tool/);
        assert.match(error.message, /find_ticket/);
        return true;
      },
    );
    new McpServerPrimitives([first, other]);
  });

  it('refuses two prompts with one name', () => {
    const prompt = (name: string) =>
      new McpServerPrompt({
        name,
        access: signedIn,
        handler: () => ({ messages: [] }),
      });

    assert.throws(
      () =>
        new McpServerPrimitives([
          prompt('reply_to_ticket'),
          prompt('close_ticket'),
          prompt('reply_to_ticket'),
        ]),
      (error) => {
        assert.ok(error instanceof McpDuplicatePrimitiveError);
        assert.match(error.message, /prompt/);
        assert.match(error.message, /reply_to_ticket/);
        return true;
      },
    );
    new McpServerPrimitives([
      prompt('reply_to_ticket'),
      prompt('close_ticket'),
    ]);
  });

  it('refuses two resources with one name', () => {
    const resource = (name: string, uri: string) =>
      new McpServerResource({
        name,
        uri,
        access: signedIn,
        handler: () => ({ contents: [] }),
      });

    assert.throws(
      () =>
        new McpServerPrimitives([
          resource('opening_hours', 'support://opening-hours'),
          resource('opening_hours', 'support://weekend-hours'),
        ]),
      (error) => {
        assert.ok(error instanceof McpDuplicatePrimitiveError);
        assert.match(error.message, /resource/);
        assert.match(error.message, /opening_hours/);
        return true;
      },
    );
  });

  void it.each(
    [
      ['ui://support/ticket.html', 'ui://support/ticket.html'],
      ['ui://support/ticket.html', 'UI://support/ticket.html'],
      ['https://support.test', 'https://SUPPORT.test:443/'],
      ['ui://support/old/../ticket.html', 'ui://support/ticket.html'],
    ],
    ([uri, sameUri]) =>
      it(`refuses two resources with the URIs ${uri} and ${sameUri}`, () => {
        const resource = (name: string, at: string) =>
          new McpServerResource({
            name,
            uri: at,
            access: signedIn,
            handler: () => ({ contents: [] }),
          });

        assert.throws(
          () =>
            new McpServerPrimitives([
              resource('ticket_view', uri),
              resource('other_view', 'ui://support/other.html'),
              resource('ticket_page', sameUri),
            ]),
          (error) => {
            assert.ok(error instanceof McpDuplicatePrimitiveError);
            assert.match(error.message, /resource/);
            for (const part of [
              `ticket_view (${uri})`,
              `ticket_page (${sameUri})`,
              new URL(uri).href,
            ]) {
              assert.ok(error.message.includes(part), error.message);
            }
            return true;
          },
        );
        new McpServerPrimitives([
          resource('ticket_view', uri),
          resource('other_view', 'ui://support/other.html'),
        ]);
      }),
  );

  it('accepts a tool, a prompt and a resource that share a name', () => {
    const name = 'find_ticket';

    new McpServerPrimitives([
      new McpServerTool({
        name,
        access: signedIn,
        handler: () => ({ content: [] }),
      }),
      new McpServerPrompt({
        name,
        access: signedIn,
        handler: () => ({ messages: [] }),
      }),
      new McpServerResource({
        name,
        uri: 'support://find-ticket',
        access: signedIn,
        handler: () => ({ contents: [] }),
      }),
    ]);
  });

  it('refuses a resource whose URI is not a URL', () => {
    const openingHours = new McpServerResource({
      name: 'opening_hours',
      uri: 'opening-hours',
      access: signedIn,
      handler: () => ({ contents: [] }),
    });

    assert.throws(() => new McpServerPrimitives([openingHours]), {
      name: 'TypeError',
      code: 'ERR_INVALID_URL',
      input: 'opening-hours',
    });
  });
});
