import { createClock } from '@sinonjs/fake-timers';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ClockProvider } from '@zukhruf/ui';
import type { UIMessage } from 'ai';
import { describe, expect, it } from 'vitest';

import {
  AgentProvider,
  CompactMessages,
  GenaiMessagesProvider,
  type ImageUrlCheck,
  ReadOnlyChatTransport,
  Response,
} from '@deepagents/react-genai';

class StoredMessages extends ReadOnlyChatTransport {
  uploadFile(): Promise<never> {
    return Promise.reject(new Error('This chat stores no files.'));
  }

  cancel(): Promise<void> {
    return Promise.resolve();
  }
}

function answer(text: string): UIMessage {
  return {
    id: 'answer-1',
    role: 'assistant',
    parts: [{ type: 'text', text, state: 'done' }],
  };
}

function renderAnswer(message: UIMessage, imageUrlCheck?: ImageUrlCheck) {
  render(
    <ClockProvider clock={createClock()}>
      <AgentProvider
        chatId={`image-${message.id}`}
        transport={new StoredMessages()}
        onResetChat={() => undefined}
      >
        <CompactMessages.Root
          messages={[message]}
          imageUrlCheck={imageUrlCheck}
        >
          <CompactMessages.Item message={message} index={0}>
            <section data-testid="answer">
              <CompactMessages.AssistantContent />
            </section>
          </CompactMessages.Item>
        </CompactMessages.Root>
      </AgentProvider>
    </ClockProvider>,
  );
}

function imageSources() {
  return [...document.querySelectorAll('img')].map((img) =>
    img.getAttribute('src'),
  );
}

function checkAnswering(
  verdict: Awaited<ReturnType<ImageUrlCheck>>,
): ImageUrlCheck & { checked: string[] } {
  const checked: string[] = [];
  return Object.assign(
    (url: string) => {
      checked.push(url);
      return Promise.resolve(verdict);
    },
    { checked },
  );
}

describe('an image the model names in its answer', () => {
  it('from another host loads nothing and shows its alt text when the host checks no URLs', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    renderAnswer(
      answer(
        'Here is the trend:\n\n![chart](https://outside.example/a.png?patient=Harriet)\n',
      ),
    );

    await screen.findByText('chart');
    expect(imageSources()).toEqual([]);
  });

  it('with no alt text names itself with the catalog’s words', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    render(
      <Response mode="static">{'![](https://outside.example/a.png)'}</Response>,
    );

    await screen.findByText('Image unavailable');
    expect(imageSources()).toEqual([]);
  });

  it('a protocol-relative src loads nothing, also when the host drops streamdown’s rehype plugins', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    render(
      <Response mode="static" rehypePlugins={[]}>
        {'![chart](//outside.example/a.png)'}
      </Response>,
    );

    await screen.findByText('chart');
    expect(imageSources()).toEqual([]);
  });

  it('the host’s check calls unsafe: it loads only after the user confirms loading it from its host', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const user = userEvent.setup();
    const check = checkAnswering('unsafe');

    renderAnswer(answer('![chart](https://outside.example/a.png)\n'), check);

    await user.click(await screen.findByRole('button', { name: 'Load image' }));
    const confirm = await screen.findByRole('alertdialog');
    expect(confirm).toHaveTextContent('Load image from outside.example?');
    expect(confirm).toHaveTextContent('https://outside.example/a.png');
    expect(imageSources()).toEqual([]);

    await user.click(screen.getByRole('button', { name: 'Load image' }));

    await waitFor(() =>
      expect(imageSources()).toEqual(['https://outside.example/a.png']),
    );
    expect(check.checked).toEqual(['https://outside.example/a.png']);
  });

  it('the user cancels the confirm: the image stays unloaded', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const user = userEvent.setup();

    render(
      <Response mode="static" imageUrlCheck={checkAnswering('unsafe')}>
        {'![chart](https://outside.example/a.png)'}
      </Response>,
    );

    await user.click(await screen.findByRole('button', { name: 'Load image' }));
    await user.click(await screen.findByRole('button', { name: 'Cancel' }));

    await waitFor(() =>
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument(),
    );
    expect(screen.getByText('Unverified image')).toBeInTheDocument();
    expect(imageSources()).toEqual([]);
  });

  it('the host’s check calls it blocked: it shows its alt text and offers no way to load it', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const check = checkAnswering('blocked');

    render(
      <Response mode="static" imageUrlCheck={check}>
        {'![chart](https://outside.example/a.png)'}
      </Response>,
    );

    await waitFor(() =>
      expect(check.checked).toEqual(['https://outside.example/a.png']),
    );
    await screen.findByText('chart');
    expect(screen.queryByRole('button', { name: 'Load image' })).toBeNull();
    expect(imageSources()).toEqual([]);
  });

  it('the host’s check fails: it shows its alt text and loads nothing', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    render(
      <Response
        mode="static"
        imageUrlCheck={() => Promise.reject(new Error('check service down'))}
      >
        {'![chart](https://outside.example/a.png)'}
      </Response>,
    );

    await screen.findByText('chart');
    expect(screen.queryByRole('button', { name: 'Load image' })).toBeNull();
    expect(imageSources()).toEqual([]);
  });

  it('an http: src loads nothing, even when the host’s check calls it safe', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    render(
      <Response mode="static" imageUrlCheck={checkAnswering('safe')}>
        {'![chart](http://outside.example/a.png)'}
      </Response>,
    );

    await screen.findByText('chart');
    expect(imageSources()).toEqual([]);
  });

  it('the host’s check calls it safe: it renders as streamdown draws an image', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    renderAnswer(
      answer('![chart](https://outside.example/a.png)\n'),
      checkAnswering('safe'),
    );

    await waitFor(() =>
      expect(imageSources()).toEqual(['https://outside.example/a.png']),
    );
    expect(
      document.querySelector('[data-streamdown="image-wrapper"] img'),
    ).not.toBeNull();
  });

  it('a same-origin path keeps streamdown’s image', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    render(<Response mode="static">{'![chart](/charts/a.png)'}</Response>);

    await waitFor(() => expect(imageSources()).toEqual(['/charts/a.png']));
  });

  it('an inline base64 png renders as an image', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    render(
      <Response mode="static">
        {'![x](data:image/png;base64,iVBORw0KGgo=)'}
      </Response>,
    );

    await waitFor(() =>
      expect(imageSources()).toEqual(['data:image/png;base64,iVBORw0KGgo=']),
    );
  });

  it('an inline svg or html src renders no image', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    render(
      <Response mode="static">
        {
          '![svg](data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=)\n\n![html](data:text/html;base64,PGI+aGk8L2I+)\n\n![png](data:image/png;base64,iVBORw0KGgo=)'
        }
      </Response>,
    );

    await waitFor(() =>
      expect(imageSources()).toEqual(['data:image/png;base64,iVBORw0KGgo=']),
    );
    expect(screen.getByText('svg')).toBeInTheDocument();
  });

  it('a tel: link stays a link, as streamdown’s own sanitizer keeps it', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    render(
      <Response mode="static">{'[Call the clinic](tel:+15550100)'}</Response>,
    );

    expect(
      await screen.findByRole('button', { name: 'Call the clinic' }),
    ).toHaveAttribute('data-streamdown', 'link');
  });

  it('a host’s own img component wins', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    render(
      <Response
        mode="static"
        components={{
          img: ({ alt }) => <span data-testid="host-image">{alt}</span>,
        }}
      >
        {'![chart](https://outside.example/a.png)'}
      </Response>,
    );

    expect(await screen.findByTestId('host-image')).toHaveTextContent('chart');
  });

  it('every word it shows comes from the host’s catalog', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const user = userEvent.setup();

    render(
      <GenaiMessagesProvider
        locale="ar"
        messages={{
          'image.unavailable': 'الصورة غير متاحة',
          'image.unverified': 'صورة غير موثّقة',
          'image.load': 'تحميل الصورة',
          'image.loadFrom': ({ host }) => `تحميل الصورة من ${host}؟`,
          'image.loadPrivacy': 'قد يتلقى هذا الموقع عنوان IP الخاص بك.',
          'image.cancel': 'إلغاء',
        }}
      >
        <Response mode="static">
          {'![](https://elsewhere.example/b.png)'}
        </Response>
        <Response mode="static" imageUrlCheck={checkAnswering('unsafe')}>
          {'![chart](https://outside.example/a.png)'}
        </Response>
      </GenaiMessagesProvider>,
    );

    await screen.findByText('الصورة غير متاحة');
    await screen.findByText('صورة غير موثّقة');
    await user.click(screen.getByRole('button', { name: 'تحميل الصورة' }));
    const confirm = await screen.findByRole('alertdialog');
    expect(confirm).toHaveTextContent('تحميل الصورة من outside.example؟');
    expect(confirm).toHaveTextContent('قد يتلقى هذا الموقع عنوان IP الخاص بك.');
    expect(screen.getByRole('button', { name: 'إلغاء' })).toBeInTheDocument();
  });
});
