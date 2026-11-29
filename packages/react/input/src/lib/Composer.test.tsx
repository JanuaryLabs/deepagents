import { createClock } from '@sinonjs/fake-timers';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Editor } from '@tiptap/react';
import { ClockProvider } from '@zukhruf/ui';
import { type ReactNode, useState } from 'react';
import { describe, expect, it, vi } from 'vitest';

import {
  Composer,
  type ComposerDraftSource,
  type ComposerInitialDraft,
  type ComposerItem,
  type ComposerItemEntry,
  type ComposerPreparedPayload,
  type ComposerRootProps,
  type ComposerState,
  type ComposerSubmission,
  type ComposerUploadedFile,
  createComposerDraftSource,
  createComposerState,
  createDraftFromPersistedText,
  createPersistedTextFromDraft,
  prepareComposerPayload,
  useComposer,
} from '@deepagents/react-input/browser';

import {
  attachFilesWords,
  attachmentsWords,
  editorWords,
  expandedTextLimitMessage,
  footerWords,
  popupWords,
  rootWords,
  shortcutsWords,
} from '../testing/english-words.ts';
import { FakeClock } from '../testing/fake-clock.tsx';

const COMMAND_TRIGGERS = ['/'];

const SLASH_COMMANDS = [
  {
    trigger: '/',
    id: 'cmd-review',
    value: 'review',
    atomic: false,
    label: 'Review',
    detail: 'Review the current prompt',
    aliases: ['inspect'],
    searchTerms: ['code review'],
    supportsArgs: true,
  },
  {
    trigger: '/',
    id: 'cmd-plan',
    value: 'plan',
    atomic: false,
    label: 'Plan',
    detail: 'Enter planning mode',
    supportsArgs: true,
  },
  {
    trigger: '/',
    id: 'cmd-diff',
    value: 'diff',
    atomic: false,
    label: 'Diff',
    detail: 'Show the current diff',
  },
  {
    trigger: '/',
    id: 'cmd-skills',
    value: 'skills',
    atomic: false,
    label: 'Skills',
    detail: 'Open skills',
  },
  {
    trigger: '/',
    id: 'cmd-debug',
    value: 'debug',
    atomic: false,
    label: 'Debug',
    detail: 'Hidden debug command',
    visibility: 'hidden' as const,
  },
  {
    trigger: '/',
    id: 'cmd-labs',
    value: 'labs',
    atomic: false,
    label: 'Labs',
    detail: 'Disabled experimental command',
    availability: 'disabled' as const,
  },
];

const MENTION_CANDIDATES = [
  {
    id: 'plugin-frontend',
    trigger: '@',
    value: 'frontend',
    label: 'frontend',
    atomic: true,
    detail: 'plugin',
    payload: { path: 'plugin://frontend', type: 'plugin' },
  },
  {
    id: 'skill-react-test',
    trigger: '$',
    value: 'react-test',
    label: 'react-test',
    atomic: true,
    detail: 'skill',
    persistsAs: '[$react-test](skill://react-test)',
    payload: {
      path: 'skill:///Users/ezzabuzaid/.agents/skills/react-test/SKILL.md',
      type: 'skill',
    },
  },
  {
    id: 'app-dashboards',
    trigger: '@',
    value: 'dashboards',
    label: 'dashboards',
    atomic: true,
    detail: 'app',
    payload: { path: 'app://dashboards', type: 'app' },
  },
  {
    id: 'file-layout',
    trigger: '@',
    value: 'apps/frontend/src/app/routes/Layout.tsx',
    label: 'apps/frontend/src/app/routes/Layout.tsx',
    atomic: true,
    detail: 'file',
    payload: {
      path: 'file://apps/frontend/src/app/routes/Layout.tsx',
      type: 'file',
    },
  },
];

const LARGE_PASTE = Array.from(
  { length: 32 },
  (_, index) =>
    `-- batch ${index + 1}
CREATE TABLE invoices (
  id uuid primary key,
  status text not null,
  total_cents integer not null
);

SELECT status, sum(total_cents) FROM invoices GROUP BY status;`,
).join('\n\n');

const REMOTE_IMAGE_URL = 'https://example.test/chart.png';

function registryTriggers({
  slashCommands = SLASH_COMMANDS,
  mentionCandidates = MENTION_CANDIDATES,
}: {
  slashCommands?: ComposerItemEntry[];
  mentionCandidates?: ComposerItemEntry[];
} = {}) {
  return [
    <Composer.Trigger key="slash" trigger="/">
      {slashCommands.map((command) => (
        <Composer.Command key={command.id} {...command} />
      ))}
    </Composer.Trigger>,
    ...mentionCandidates.map((candidate) => (
      <Composer.Trigger key={candidate.id} trigger={candidate.trigger}>
        <Composer.Mention {...candidate} />
      </Composer.Trigger>
    )),
  ];
}

function draftFromState(state: ComposerState): ComposerInitialDraft {
  return {
    text: state.text,
    elements: state.elements,
    mentionBindings: state.mentionBindings,
    remoteImages: state.remoteImages,
    pendingPastes: state.pendingPastes,
  };
}

function seedDraft(state: ComposerState): string {
  const key = `draft-${crypto.randomUUID()}`;
  localStorage.setItem(
    `composer-draft:v1:${key}`,
    JSON.stringify(
      createComposerDraftSource(
        state,
        createPersistedTextFromDraft(draftFromState(state)),
      ),
    ),
  );
  return key;
}

function stateFromPersistedPrompt(text: string) {
  return createComposerState({
    commandTriggers: COMMAND_TRIGGERS,
    initialDraft: createDraftFromPersistedText({
      text,
      slashCommands: SLASH_COMMANDS,
      commandTriggers: COMMAND_TRIGGERS,
      mentionCandidates: MENTION_CANDIDATES,
    }),
    slashCommands: SLASH_COMMANDS,
    mentionCandidates: MENTION_CANDIDATES,
  });
}

function renderRichInput(
  options: {
    disabled?: boolean;
    initialText?: string;
    initialState?: ComposerState;
    initialRemoteImageUrls?: string[];
    mentionCandidates?: ComposerItemEntry[];
    slashCommands?: ComposerItemEntry[];
    isTaskRunning?: boolean;
    maxExpandedTextChars?: number;
    persistDraft?: boolean;
    send?: (submission: ComposerSubmission) => Promise<unknown> | void;
  } = {},
) {
  const user = userEvent.setup();
  render(<RichInputScenario {...options} />, { wrapper: FakeClock });
  return {
    user,
    prompt: screen.getByRole<HTMLElement>('textbox', {
      name: /rich prompt composer/i,
    }),
    submissions: () => screen.getByRole('region', { name: /submission log/i }),
  };
}

function RichInputScenario({
  disabled = false,
  initialText = '',
  initialState: providedInitialState,
  initialRemoteImageUrls,
  mentionCandidates = MENTION_CANDIDATES,
  slashCommands = SLASH_COMMANDS,
  isTaskRunning = false,
  maxExpandedTextChars,
  persistDraft = true,
  send,
}: {
  disabled?: boolean;
  initialText?: string;
  initialState?: ComposerState;
  initialRemoteImageUrls?: string[];
  mentionCandidates?: ComposerItemEntry[];
  slashCommands?: ComposerItemEntry[];
  isTaskRunning?: boolean;
  maxExpandedTextChars?: number;
  persistDraft?: boolean;
  send?: (submission: ComposerSubmission) => Promise<unknown> | void;
}) {
  const [running, setRunning] = useState(isTaskRunning);
  const initialState =
    providedInitialState ??
    createComposerState({
      commandTriggers: COMMAND_TRIGGERS,
      text: initialText,
      slashCommands,
      mentionCandidates,
      remoteImageUrls: initialRemoteImageUrls,
    });
  const [draftKey] = useState(() =>
    persistDraft ? seedDraft(initialState) : undefined,
  );
  const [submissions, setSubmissions] = useState<ComposerSubmission[]>([]);
  const [snapshot, setSnapshot] = useState<{
    state: ComposerState;
    prepared: ComposerPreparedPayload;
  }>({
    state: initialState,
    prepared: prepareComposerPayload(
      initialState,
      slashCommands,
      COMMAND_TRIGGERS,
    ),
  });

  return (
    <>
      <Composer.Root
        {...rootWords}
        draftKey={draftKey}
        disabled={disabled}
        isTaskRunning={running}
        expandedTextLimit={
          maxExpandedTextChars === undefined
            ? undefined
            : {
                maxChars: maxExpandedTextChars,
                message: expandedTextLimitMessage,
              }
        }
        onStateChange={(state, prepared) => setSnapshot({ state, prepared })}
        onSubmit={(submission) => {
          setSubmissions((current) => [submission, ...current]);
          return send?.(submission);
        }}
      >
        {registryTriggers({ slashCommands, mentionCandidates })}
        <Composer.Popup {...popupWords} />
        <Composer.Content>
          <Composer.Toolbar>
            <Composer.AttachFiles {...attachFilesWords}>
              Browse image files
            </Composer.AttachFiles>
            <Composer.AddRemoteImage url={REMOTE_IMAGE_URL}>
              Add remote image
            </Composer.AddRemoteImage>
            <Composer.InsertPaste content={LARGE_PASTE}>
              Insert large paste
            </Composer.InsertPaste>
            <Composer.InsertRichLink
              href="https://github.com/openai/composer"
              label="openai/composer"
              metadata={{
                title: 'OpenAI Composer',
                description: 'Open-source coding agent',
                siteName: 'GitHub',
                domain: 'github.com',
              }}
            >
              Insert rich link
            </Composer.InsertRichLink>
            <Composer.Submit>Submit prompt</Composer.Submit>
            <Composer.Reset>Reset rich prompt</Composer.Reset>
          </Composer.Toolbar>
          <Composer.RemoteImages />
          <Composer.Attachments {...attachmentsWords} />
          <Composer.Editor {...editorWords} />
          <Composer.Error />
        </Composer.Content>
        <Composer.Shortcuts {...shortcutsWords} />
        <Composer.Footer {...footerWords} />
      </Composer.Root>
      <button type="button" onClick={() => setRunning((current) => !current)}>
        Toggle running
      </button>
      <SubmissionLog submissions={submissions} />
      <section aria-label="Rich composer snapshot">
        <p>Draft: {snapshot.state.text}</p>
        <p>History: {snapshot.state.history.length}</p>
        <p>
          Prepared:{' '}
          {snapshot.prepared
            ? `${snapshot.prepared.mode}:${snapshot.prepared.persistedPrompt}`
            : 'empty'}
        </p>
      </section>
    </>
  );
}

function RichCompoundActionScenario() {
  const initialState = createComposerState({
    commandTriggers: COMMAND_TRIGGERS,
    text: 'compound prompt',
    slashCommands: SLASH_COMMANDS,
    mentionCandidates: MENTION_CANDIDATES,
  });
  const [draftKey] = useState(() => seedDraft(initialState));
  const [lastClick, setLastClick] = useState('none');
  const [submissions, setSubmissions] = useState<ComposerSubmission[]>([]);

  return (
    <>
      <Composer.Root
        {...rootWords}
        draftKey={draftKey}
        onSubmit={(submission) =>
          setSubmissions((current) => [submission, ...current])
        }
      >
        {registryTriggers()}
        <Composer.Popup {...popupWords} />
        <Composer.Content>
          <Composer.Editor {...editorWords} />
        </Composer.Content>
        <Composer.Submit
          onClick={(event) => {
            event.preventDefault();
            setLastClick('blocked');
          }}
          render={<button type="button" />}
        >
          Blocked rich child submit
        </Composer.Submit>
        <Composer.Submit
          onClick={() => setLastClick('allowed')}
          render={<button type="button" />}
        >
          Allowed rich child submit
        </Composer.Submit>
      </Composer.Root>
      <p>Last rich child click: {lastClick}</p>
      <SubmissionLog submissions={submissions} />
    </>
  );
}

function RichDisabledAnchorActionScenario() {
  const initialState = createComposerState({
    commandTriggers: COMMAND_TRIGGERS,
    text: 'disabled rich prompt',
    slashCommands: SLASH_COMMANDS,
    mentionCandidates: MENTION_CANDIDATES,
  });
  const [draftKey] = useState(() => seedDraft(initialState));
  const [submissions, setSubmissions] = useState<ComposerSubmission[]>([]);

  return (
    <>
      <Composer.Root
        {...rootWords}
        draftKey={draftKey}
        disabled
        onSubmit={(submission) =>
          setSubmissions((current) => [submission, ...current])
        }
      >
        {registryTriggers()}
        <Composer.Popup {...popupWords} />
        <Composer.Content>
          <Composer.Editor {...editorWords} />
        </Composer.Content>
        <Composer.Submit nativeButton={false} render={<a href="/submit" />}>
          Disabled rich anchor submit
        </Composer.Submit>
      </Composer.Root>
      <SubmissionLog submissions={submissions} />
    </>
  );
}

function RichContextConsumerScenario() {
  const initialState = createComposerState({
    commandTriggers: COMMAND_TRIGGERS,
    text: 'rich context prompt',
    slashCommands: SLASH_COMMANDS,
    mentionCandidates: MENTION_CANDIDATES,
  });
  const [draftKey] = useState(() => seedDraft(initialState));
  const [submissions, setSubmissions] = useState<ComposerSubmission[]>([]);

  return (
    <>
      <Composer.Root
        {...rootWords}
        draftKey={draftKey}
        onSubmit={(submission) =>
          setSubmissions((current) => [submission, ...current])
        }
      >
        {registryTriggers()}
        <Composer.Popup {...popupWords} />
        <Composer.Content>
          <Composer.Editor {...editorWords} />
        </Composer.Content>
        <RichContextConsumer />
      </Composer.Root>
      <SubmissionLog submissions={submissions} />
    </>
  );
}

function RichCustomPopupScenario() {
  const initialState = createComposerState({
    commandTriggers: COMMAND_TRIGGERS,
    slashCommands: SLASH_COMMANDS,
    mentionCandidates: MENTION_CANDIDATES,
  });
  const [draftKey] = useState(() => seedDraft(initialState));
  const [submissions, setSubmissions] = useState<ComposerSubmission[]>([]);

  return (
    <>
      <Composer.Root
        {...rootWords}
        draftKey={draftKey}
        onSubmit={(submission) =>
          setSubmissions((current) => [submission, ...current])
        }
      >
        {registryTriggers()}
        <Composer.Content>
          <Composer.Editor {...editorWords} />
        </Composer.Content>
        <RichSlashToggle />
        <RichCustomPopup />
      </Composer.Root>
      <SubmissionLog submissions={submissions} />
    </>
  );
}

function RichContextConsumer() {
  const { state, actions, meta } = useComposer('RichContextConsumer');
  return (
    <section aria-label="Rich context consumer">
      <p>Context draft: {state.text}</p>
      <p>Context disabled: {String(meta.disabled)}</p>
      <button type="button" onClick={actions.submit}>
        Rich context submit
      </button>
    </section>
  );
}

function RichCustomPopup() {
  const { actions, meta } = useComposer('RichCustomPopup');
  if (!meta.activePopup) {
    return <p>No custom rich popup</p>;
  }
  return (
    <section aria-label="Rich custom popup">
      {meta.suggestions.map((suggestion, index) => (
        <button
          key={`item:${suggestion.id}`}
          type="button"
          onMouseDown={(event) => {
            event.preventDefault();
            actions.acceptSuggestion({ index });
          }}
        >
          Custom {`${suggestion.trigger}${suggestion.value}`}
        </button>
      ))}
    </section>
  );
}

function RichSlashToggle() {
  const { actions } = useComposer('RichSlashToggle');
  return (
    <button type="button" onClick={actions.toggleSlashMenu}>
      Toggle rich suggestions
    </button>
  );
}

function SubmissionLog({ submissions }: { submissions: ComposerSubmission[] }) {
  return (
    <section aria-label="Submission log">
      {submissions.length === 0 ? (
        <p>No submissions</p>
      ) : (
        submissions.map((submission, index) => (
          <article aria-label={`Submission ${index + 1}`} key={submission.id}>
            <p>Mode: {submission.mode}</p>
            <p>Action: {submission.action}</p>
            <p>Command: {submission.command ?? 'none'}</p>
            <p>Args: {submission.args ?? 'none'}</p>
            <p>Text: {submission.persistedPrompt || 'empty'}</p>
            <p>Expanded: {submission.prompt || 'empty'}</p>
            <ul aria-label="Submission items">
              {submission.items.map((item, itemIndex) => (
                <li key={`${item.type}-${itemIndex}`}>
                  {formatSubmissionItem(item)}
                </li>
              ))}
            </ul>
          </article>
        ))
      )}
    </section>
  );
}

function formatSubmissionItem(item: ComposerSubmission['items'][number]) {
  if (item.type === 'text') {
    return `text:${item.text}`;
  }
  if (item.type === 'image' || item.type === 'video' || item.type === 'audio') {
    return `${item.type}:${item.file.name}:${item.file.size}`;
  }
  if (item.type === 'remote_image') {
    return `remote_image:${item.url}`;
  }
  if (item.type === 'uploaded_file') {
    return `uploaded_file:${item.file.name}`;
  }
  if (item.type === 'link') {
    return `link:${item.text}:${item.href}`;
  }
  if (item.type === 'rich_link') {
    return `rich_link:${item.text}:${item.href}:${item.metadata?.title ?? ''}`;
  }
  return `${item.type}:${item.trigger}${item.value}`;
}

describe('Composer compound API', () => {
  it('throws a component-specific error when a compound consumer is rendered outside Root', () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    expect(() =>
      render(<OrphanRichConsumer />, { wrapper: FakeClock }),
    ).toThrow('OrphanRichConsumer must be used inside Composer.Root.');
  });

  it('renders action triggers as non-submit buttons by default', () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    renderRichInput();

    expect(
      screen.getByRole('button', { name: /submit prompt/i }),
    ).toHaveAttribute('type', 'button');
  });

  it('labels the editor with auto direction', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    render(
      <Composer.Root {...rootWords}>
        <Composer.Editor {...editorWords} />
      </Composer.Root>,
      { wrapper: FakeClock },
    );

    const prompt = await screen.findByRole('textbox', {
      name: /rich prompt composer/i,
    });
    expect(prompt).toHaveAttribute('dir', 'auto');
  });

  it('labels the editor from editorAriaLabel', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    render(
      <Composer.Root {...rootWords} editorAriaLabel="Message">
        <Composer.Editor {...editorWords} />
      </Composer.Root>,
      { wrapper: FakeClock },
    );

    expect(
      await screen.findByRole('textbox', { name: 'Message' }),
    ).toBeInTheDocument();
  });

  it('relabels the editor when editorAriaLabel changes', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const view = render(
      <Composer.Root {...rootWords} editorAriaLabel="Message">
        <Composer.Editor {...editorWords} />
      </Composer.Root>,
      { wrapper: FakeClock },
    );
    await screen.findByRole('textbox', { name: 'Message' });

    view.rerender(
      <Composer.Root {...rootWords} editorAriaLabel="Reply">
        <Composer.Editor {...editorWords} />
      </Composer.Root>,
    );

    expect(
      await screen.findByRole('textbox', { name: 'Reply' }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('textbox', { name: 'Message' }),
    ).not.toBeInTheDocument();
  });

  it('supports render action triggers while honoring prevented clicks', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const user = userEvent.setup();
    render(<RichCompoundActionScenario />, { wrapper: FakeClock });

    await user.click(
      screen.getByRole('button', { name: /blocked rich child submit/i }),
    );

    expect(
      screen.getByText(/last rich child click: blocked/i),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('region', { name: /submission log/i }),
    ).toHaveTextContent('No submissions');

    await user.click(
      screen.getByRole('button', { name: /allowed rich child submit/i }),
    );

    expect(
      screen.getByText(/last rich child click: allowed/i),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('region', { name: /submission log/i }),
    ).toHaveTextContent('Text: compound prompt');
  });

  it('marks disabled non-native render actions without leaking native disabled', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const user = userEvent.setup();
    render(<RichDisabledAnchorActionScenario />, { wrapper: FakeClock });

    const submit = screen.getByRole('button', {
      name: /disabled rich anchor submit/i,
    });

    expect(submit).toHaveAttribute('aria-disabled', 'true');
    expect(submit).not.toHaveAttribute('disabled');

    await user.click(submit);

    expect(
      screen.getByRole('region', { name: /submission log/i }),
    ).toHaveTextContent('No submissions');
  });

  it('exposes state, actions, and meta to custom compound children', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const user = userEvent.setup();
    render(<RichContextConsumerScenario />, { wrapper: FakeClock });

    expect(
      screen.getByRole('region', { name: /rich context consumer/i }),
    ).toHaveTextContent('Context draft: rich context prompt');
    expect(
      screen.getByRole('region', { name: /rich context consumer/i }),
    ).toHaveTextContent('Context disabled: false');

    await user.click(
      screen.getByRole('button', { name: /rich context submit/i }),
    );

    expect(
      screen.getByRole('region', { name: /submission log/i }),
    ).toHaveTextContent('Text: rich context prompt');
  });

  it('lets custom popup children accept a non-highlighted slash suggestion by index', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const user = userEvent.setup();
    render(<RichCustomPopupScenario />, { wrapper: FakeClock });

    const prompt = screen.getByRole('textbox', {
      name: /rich prompt composer/i,
    });
    await user.click(prompt);
    await user.keyboard('/');

    await user.click(
      await screen.findByRole('button', { name: /custom \/diff/i }),
    );

    expect(
      screen.getByRole('region', { name: /submission log/i }),
    ).toHaveTextContent('No submissions');
    expect(prompt).toHaveTextContent('/diff');
  });

  it('lets custom popup children accept a non-highlighted mention suggestion by index', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const user = userEvent.setup();
    render(<RichCustomPopupScenario />, { wrapper: FakeClock });

    const prompt = screen.getByRole('textbox', {
      name: /rich prompt composer/i,
    });
    await user.click(prompt);
    await user.keyboard('inspect @');

    await user.click(
      await screen.findByRole('button', { name: /custom @dashboards/i }),
    );
    await user.keyboard('soon');
    await user.keyboard('{Enter}');

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /submission log/i }),
      ).toHaveTextContent('Text: inspect @dashboards soon');
    });
    expect(
      screen.getByRole('region', { name: /submission log/i }),
    ).toHaveTextContent('item:@dashboards');
  });
});

describe('Composer words from the host', () => {
  const words = {
    editorAriaLabel: 'Votre message',
    placeholder: 'Écrivez ici',
    submitFailedMessage: 'Envoi impossible',
    attachments: 'Pièces jointes',
    attachmentLabel: ({
      media,
      number,
    }: {
      media: 'image' | 'video' | 'audio';
      number: number;
    }) =>
      `${{ image: 'Image', video: 'Vidéo', audio: 'Son' }[media]} ${number}`,
    removeAttachment: (label: string) => `Retirer ${label}`,
    submitError: (error: Error) =>
      'status' in error && error.status === 413
        ? 'Fichier trop lourd'
        : 'Envoi impossible',
    attachInput: 'Joindre des médias',
    suggestions: 'Propositions',
    noMatches: 'Aucun résultat',
    takesArgs: 'arguments',
    unsupportedFile: ({ name }: { name: string | undefined }) =>
      name === undefined
        ? 'Seuls les médias se joignent : fichier sans nom'
        : `Seuls les médias se joignent : ${name}`,
    unknownCommand: ({ name }: { name: string }) =>
      `Commande inconnue : /${name}`,
    pastedTextLabel: ({ chars }: { chars: number }) =>
      `Texte collé · ${chars} caractères`,
    missingAttachment: ({ label }: { label: string }) =>
      `Pièce jointe perdue : ${label}`,
    tooLong: ({ chars, maxChars }: { chars: number; maxChars: number }) =>
      `Trop long : ${chars} sur ${maxChars} caractères`,
  };

  function WordsScenario({
    onSubmit,
    draftKey,
    maxChars,
    isTaskRunning,
    children,
  }: {
    onSubmit?: (submission: ComposerSubmission) => Promise<unknown> | void;
    draftKey?: string;
    maxChars?: number;
    isTaskRunning?: boolean;
    children?: ReactNode;
  }) {
    return (
      <Composer.Root
        draftKey={draftKey}
        editorAriaLabel={words.editorAriaLabel}
        attachmentLabel={words.attachmentLabel}
        pastedTextLabel={words.pastedTextLabel}
        submitFailedMessage={words.submitFailedMessage}
        submitErrorMessage={words.submitError}
        unsupportedFileMessage={words.unsupportedFile}
        unknownCommandMessage={words.unknownCommand}
        missingAttachmentMessage={words.missingAttachment}
        expandedTextLimit={
          maxChars === undefined
            ? undefined
            : { maxChars, message: words.tooLong }
        }
        isTaskRunning={isTaskRunning}
        onSubmit={onSubmit}
      >
        {registryTriggers()}
        <Composer.Popup
          listboxLabel={words.suggestions}
          noMatchesLabel={words.noMatches}
          argsLabel={words.takesArgs}
        />
        <Composer.Content>
          <Composer.Toolbar>
            <Composer.AttachFiles inputLabel={words.attachInput}>
              Browse
            </Composer.AttachFiles>
            <Composer.AddRemoteImage url={REMOTE_IMAGE_URL}>
              Add remote image
            </Composer.AddRemoteImage>
          </Composer.Toolbar>
          <Composer.RemoteImages data-testid="remote-images" />
          <Composer.Attachments
            aria-label={words.attachments}
            removeLabel={words.removeAttachment}
            removeIcon={<svg aria-hidden data-icon="host-remove" />}
          />
          <Composer.Editor placeholder={words.placeholder} />
          <Composer.Error />
        </Composer.Content>
        {children}
      </Composer.Root>
    );
  }

  it('labels the editor, its placeholder, the file input, the attachments list and each remove button', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const user = userEvent.setup();
    render(<WordsScenario />, { wrapper: FakeClock });
    const prompt = await screen.findByRole('textbox', {
      name: words.editorAriaLabel,
    });

    await user.upload(
      screen.getByLabelText(words.attachInput),
      new File(['png'], 'chart.png', { type: 'image/png' }),
    );

    expect({
      placeholder: prompt.getAttribute('aria-placeholder'),
      list: (await screen.findByRole('list', { name: words.attachments }))
        .tagName,
      remove: screen.getAllByRole('button', { name: 'Retirer Image 1' }).length,
    }).toEqual({ placeholder: words.placeholder, list: 'DIV', remove: 1 });
  });

  it('labels the suggestions list, a command that takes args and a mention with no matches', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const user = userEvent.setup();
    render(<WordsScenario />, { wrapper: FakeClock });
    const prompt = await screen.findByRole('textbox', {
      name: words.editorAriaLabel,
    });

    await user.click(prompt);
    await user.keyboard('hello /rev');
    const listbox = await screen.findByRole('listbox', {
      name: words.suggestions,
    });
    const withArgs = within(listbox).getByRole('option').textContent;
    await user.keyboard(' @zzz');
    await waitFor(() =>
      expect(
        within(
          screen.getByRole('listbox', { name: words.suggestions }),
        ).queryByRole('option'),
      ).not.toBeInTheDocument(),
    );

    expect({
      withArgs,
      empty: screen.getByRole('listbox', { name: words.suggestions })
        .textContent,
    }).toEqual({
      withArgs: '/reviewargumentsReview the current prompt',
      empty: words.noMatches,
    });
  });

  it('says why a send failed in the host words when the rejection is not an Error', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const user = userEvent.setup();
    render(<WordsScenario onSubmit={() => Promise.reject('offline')} />, {
      wrapper: FakeClock,
    });
    const prompt = await screen.findByRole('textbox', {
      name: words.editorAriaLabel,
    });

    await user.click(prompt);
    await user.keyboard('hello{Enter}');

    expect((await screen.findByRole('alert')).textContent).toBe(
      words.submitFailedMessage,
    );
  });

  it('draws the host icon in each remove button', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const user = userEvent.setup();
    render(<WordsScenario />, { wrapper: FakeClock });

    await user.upload(
      await screen.findByLabelText(words.attachInput),
      new File(['png'], 'chart.png', { type: 'image/png' }),
    );
    const remove = await screen.findByRole('button', {
      name: 'Retirer Image 1',
    });

    expect(
      Array.from(remove.querySelectorAll('svg'), (icon) =>
        icon.getAttribute('data-icon'),
      ),
    ).toEqual(['host-remove']);
  });

  it('names each attachment in the host words: the remote-image row, each preview and each remove button', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const user = userEvent.setup();
    render(<WordsScenario />, { wrapper: FakeClock });

    await user.click(
      await screen.findByRole('button', { name: 'Add remote image' }),
    );
    await user.upload(await screen.findByLabelText(words.attachInput), [
      new File(['png'], 'chart.png', { type: 'image/png' }),
      new File(['clip'], 'clip.mp4', { type: 'video/mp4' }),
      new File(['track'], '', { type: 'audio/mpeg' }),
    ]);
    const list = await screen.findByRole('list', { name: words.attachments });
    await within(list).findByRole('img', { name: 'Image 2' });

    expect({
      remoteRow: screen.getByTestId('remote-images').textContent,
      previews: within(list)
        .getAllByRole('img')
        .map(
          (preview) =>
            preview.getAttribute('alt') ?? preview.getAttribute('aria-label'),
        ),
      unnamedChip: within(list).getByRole('img', { name: 'Son 4' }).textContent,
      remove: within(list)
        .getAllByRole('button')
        .map((button) => button.getAttribute('aria-label')),
    }).toEqual({
      remoteRow: `Image 1${REMOTE_IMAGE_URL}`,
      previews: ['Image 2', 'Vidéo 3', 'Son 4'],
      unnamedChip: '♪ Son 4audio/mpeg',
      remove: ['Retirer Image 2', 'Retirer Vidéo 3', 'Retirer Son 4'],
    });
  });

  it('draws each paste and attachment token in the host words, while the model reads the English tokens and the paste expands', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const submitted: ComposerSubmission[] = [];
    const user = userEvent.setup();
    render(
      <WordsScenario
        onSubmit={(submission) => void submitted.push(submission)}
      />,
      { wrapper: FakeClock },
    );
    const prompt = await screen.findByRole('textbox', {
      name: words.editorAriaLabel,
    });
    const pasted = 'A'.repeat(1001);

    await user.click(prompt);
    await user.keyboard('Résume ');
    fireEvent.paste(prompt, { clipboardData: clipboardText(pasted) });
    await user.keyboard(' et compare ');
    await user.upload(
      screen.getByLabelText(words.attachInput),
      new File(['png'], 'chart.png', { type: 'image/png' }),
    );
    await screen.findByRole('button', { name: 'Retirer Image 1' });
    const drawn = {
      tokens: Array.from(
        prompt.querySelectorAll('[data-composer-atom]'),
        (token) => token.textContent,
      ),
      englishTokens: /\[(Pasted Content|Image #)/.test(
        prompt.textContent ?? '',
      ),
      details: prompt.querySelectorAll('[data-composer-atom-detail]').length,
    };
    await user.keyboard('{Enter}');

    expect({
      drawn,
      prompt: submitted[0]?.prompt,
      items: submitted[0]?.items.map((item) =>
        item.type === 'image' ? `${item.type}:${item.placeholder}` : item.type,
      ),
    }).toEqual({
      drawn: {
        tokens: ['Texte collé · 1001 caractères', 'Image 1'],
        englishTokens: false,
        details: 0,
      },
      prompt: `Résume ${pasted} et compare [Image #1]`,
      items: ['image:[Image #1]', 'text'],
    });
  });

  it('renumbers the drawn tokens and the previews when an attachment goes, and a copy carries the English tokens', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    let editor: Editor | null = null;
    function GrabEditor() {
      editor = useComposer().meta.editor;
      return null;
    }
    const user = userEvent.setup();
    render(
      <WordsScenario>
        <GrabEditor />
      </WordsScenario>,
      { wrapper: FakeClock },
    );
    const prompt = await screen.findByRole('textbox', {
      name: words.editorAriaLabel,
    });
    await user.upload(screen.getByLabelText(words.attachInput), [
      new File(['png'], 'chart.png', { type: 'image/png' }),
      new File(['png'], 'plot.png', { type: 'image/png' }),
    ]);
    await user.click(
      await screen.findByRole('button', { name: 'Retirer Image 1' }),
    );
    const list = await screen.findByRole('list', { name: words.attachments });
    await waitFor(() =>
      expect(within(list).getAllByRole('img')).toHaveLength(1),
    );
    fireEvent.paste(prompt, {
      clipboardData: clipboardText('C'.repeat(1001)),
    });
    await waitFor(() =>
      expect(prompt.querySelectorAll('[data-composer-atom]')).toHaveLength(2),
    );
    const copied = new Map<string, string>();
    act(() => {
      editor?.commands.selectAll();
    });
    fireEvent.copy(prompt, {
      clipboardData: {
        clearData: () => copied.clear(),
        setData: (type: string, value: string) => copied.set(type, value),
      },
    });

    expect({
      tokens: Array.from(
        prompt.querySelectorAll('[data-composer-atom]'),
        (token) => token.textContent,
      ),
      previews: within(list)
        .getAllByRole('img')
        .map((preview) => preview.getAttribute('alt')),
      copied: copied.get('text/plain')?.trim(),
    }).toEqual({
      tokens: ['Image 1', 'Texte collé · 1001 caractères'],
      previews: ['Image 1'],
      copied: '[Image #1] [Pasted Content 1001 chars]',
    });
  });

  it('keeps the English paste token in the stored draft and draws it in the host words when the draft comes back', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const draftKey = 'host-words-paste';
    stack.defer(() => localStorage.removeItem(`composer-draft:v1:${draftKey}`));

    const pasted = 'B'.repeat(1200);
    const first = render(<WordsScenario draftKey={draftKey} />, {
      wrapper: FakeClock,
    });
    const prompt = await screen.findByRole('textbox', {
      name: words.editorAriaLabel,
    });
    fireEvent.paste(prompt, { clipboardData: clipboardText(pasted) });
    await waitFor(() =>
      expect(
        localStorage.getItem(`composer-draft:v1:${draftKey}`),
      ).not.toBeNull(),
    );
    const stored: unknown = JSON.parse(
      localStorage.getItem(`composer-draft:v1:${draftKey}`) ?? 'null',
    );
    first.unmount();

    render(<WordsScenario draftKey={draftKey} />, { wrapper: FakeClock });
    const restored = await screen.findByRole('textbox', {
      name: words.editorAriaLabel,
    });

    expect({
      stored,
      restored: Array.from(
        restored.querySelectorAll('[data-composer-atom]'),
        (token) => token.textContent,
      ),
    }).toEqual({
      stored: {
        persistedPrompt: '[Pasted Content 1200 chars]',
        remoteImages: [],
        uploadedFiles: [],
        pendingPastes: [
          {
            id: expect.any(String),
            placeholder: '[Pasted Content 1200 chars]',
            content: pasted,
          },
        ],
      },
      restored: ['Texte collé · 1200 caractères'],
    });
  });

  it('says in the host words why a send failed when the rejection is an Error, given that error', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const tooLarge = Object.assign(
      new Error('Uploading chart.png failed with HTTP 413'),
      { status: 413 },
    );
    const user = userEvent.setup();
    render(<WordsScenario onSubmit={() => Promise.reject(tooLarge)} />, {
      wrapper: FakeClock,
    });
    const prompt = await screen.findByRole('textbox', {
      name: words.editorAriaLabel,
    });

    await user.click(prompt);
    await user.keyboard('hello{Enter}');

    expect((await screen.findByRole('alert')).textContent).toBe(
      'Fichier trop lourd',
    );
  });

  it('says in the host words why a file was refused, with its name and without one', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const user = userEvent.setup({ applyAccept: false });
    render(<WordsScenario />, { wrapper: FakeClock });
    const input = await screen.findByLabelText(words.attachInput);

    await user.upload(
      input,
      new File(['a,b'], 'report.csv', { type: 'text/csv' }),
    );
    const named = (await screen.findByRole('alert')).textContent;
    await user.upload(input, new File(['a,b'], '', { type: 'text/csv' }));
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).not.toBe(named),
    );

    expect({
      named,
      unnamed: screen.getByRole('alert').textContent,
    }).toEqual({
      named: words.unsupportedFile({ name: 'report.csv' }),
      unnamed: words.unsupportedFile({ name: undefined }),
    });
  });

  it('says in the host words that a sent command is unknown', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const user = userEvent.setup();
    render(<WordsScenario onSubmit={() => Promise.resolve()} />, {
      wrapper: FakeClock,
    });
    const prompt = await screen.findByRole('textbox', {
      name: words.editorAriaLabel,
    });

    await user.click(prompt);
    await user.keyboard('/nope now{Enter}');

    expect((await screen.findByRole('alert')).textContent).toBe(
      words.unknownCommand({ name: 'nope' }),
    );
  });

  it('says in the host words that an attachment brought back by undo has no file', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const user = userEvent.setup();
    render(<WordsScenario onSubmit={() => Promise.resolve()} />, {
      wrapper: FakeClock,
    });
    const prompt = await screen.findByRole('textbox', {
      name: words.editorAriaLabel,
    });

    await user.upload(
      screen.getByLabelText(words.attachInput),
      new File(['png'], 'chart.png', { type: 'image/png' }),
    );
    // ProseMirror groups edits less than 500 ms apart into one undo step.
    await new Promise((resolve) => setTimeout(resolve, 600));
    await user.click(
      await screen.findByRole('button', { name: 'Retirer Image 1' }),
    );
    await user.click(prompt);
    await user.keyboard('{Control>}z{/Control}{Enter}');

    expect((await screen.findByRole('alert')).textContent).toBe(
      words.missingAttachment({ label: 'Image 1' }),
    );
  });

  it('says in the host words how long a prompt is over its limit', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const user = userEvent.setup();
    render(<WordsScenario maxChars={5} onSubmit={() => Promise.resolve()} />, {
      wrapper: FakeClock,
    });
    const prompt = await screen.findByRole('textbox', {
      name: words.editorAriaLabel,
    });

    await user.click(prompt);
    await user.keyboard('hello world{Enter}');

    expect((await screen.findByRole('alert')).textContent).toBe(
      words.tooLong({ chars: 11, maxChars: 5 }),
    );
  });

  it('draws the footer hints in the host words while drafting, queueing, picking a suggestion and searching history', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const footer = (
      <Composer.Footer
        data-testid="footer"
        draftHints={{
          send: 'envoyer',
          queue: 'mettre en file',
          newline: 'nouvelle ligne',
          history: 'historique',
          lineEnd: 'fin de ligne',
          killToEnd: 'couper',
          killToStart: 'couper avant',
          killWord: 'couper le mot',
          wordMove: 'mot suivant',
          yank: 'coller',
        }}
        popupHints={{ insert: 'insérer', dismiss: 'fermer' }}
        reverseSearchHints={{
          label: 'recherche inverse :',
          previous: 'précédent',
          next: 'suivant',
          accept: 'accepter',
          cancel: 'annuler',
        }}
      />
    );
    const user = userEvent.setup();
    const view = render(
      <WordsScenario onSubmit={() => Promise.resolve()}>
        {footer}
      </WordsScenario>,
      { wrapper: FakeClock },
    );
    const prompt = await screen.findByRole('textbox', {
      name: words.editorAriaLabel,
    });
    const hints = () =>
      Array.from(
        screen.getByTestId('footer').children,
        (hint) => hint.textContent,
      );

    const drafting = hints();
    view.rerender(
      <WordsScenario onSubmit={() => Promise.resolve()} isTaskRunning>
        {footer}
      </WordsScenario>,
    );
    const queueing = hints()[0];
    await user.click(prompt);
    await user.keyboard('/rev');
    await screen.findByRole('listbox', { name: words.suggestions });
    const picking = hints();
    await user.keyboard('{Escape}{Control>}a{/Control}{Backspace}');
    await user.keyboard('first{Enter}');
    fireEditorKeyDown(prompt, { key: 'r', code: 'KeyR', ctrlKey: true });
    const searching = hints();

    expect({ drafting, queueing, picking, searching }).toEqual({
      drafting: [
        'Enterenvoyer',
        'Shift Enternouvelle ligne',
        'Alt Enternouvelle ligne',
        'Ctrl J/Mnouvelle ligne',
        'Ctrl P/Nhistorique',
        'Ctrl Efin de ligne',
        'Ctrl Kcouper',
        'Ctrl Ucouper avant',
        'Ctrl Wcouper le mot',
        'Alt B/Fmot suivant',
        'Ctrl Ycoller',
      ],
      queueing: 'Entermettre en file',
      picking: ['Enterinsérer', 'Tabinsérer', 'Escfermer'],
      searching: [
        'Ctrl R',
        'recherche inverse :',
        '_',
        'Ctrl R précédent',
        'Ctrl S suivant',
        'Enter accepter',
        'Esc annuler',
      ],
    });
  });

  it('draws the keyboard shortcuts sheet in the host words', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const user = userEvent.setup();
    render(
      <WordsScenario>
        <Composer.Shortcuts
          heading="Raccourcis"
          closeLabel="fermer"
          groupTitles={{
            send: 'Envoyer',
            edit: 'Modifier',
            navigate: 'Naviguer',
          }}
          descriptions={{
            send: 'envoyer ou attendre',
            newline: 'nouvelle ligne',
            killToEnd: 'couper la fin',
            killToStart: 'couper le début',
            killWord: 'couper le mot',
            yank: 'coller',
            history: 'historique',
            reverseSearch: 'recherche inverse',
            lineEnd: 'fin de ligne',
            wordMove: 'mot suivant',
          }}
        />
      </WordsScenario>,
      { wrapper: FakeClock },
    );
    const prompt = await screen.findByRole('textbox', {
      name: words.editorAriaLabel,
    });

    await user.click(prompt);
    fireEditorKeyDown(prompt, { key: '?', code: 'Slash', shiftKey: true });
    const sheet = screen.getByRole('dialog', { name: 'Raccourcis' });

    expect({
      english:
        /Keyboard|close|send|newline|kill|yank|history|Edit|Navigate/.test(
          sheet.textContent,
        ),
      heading: within(sheet).getAllByText('Raccourcis').length,
      close: within(sheet).getAllByRole('button', { name: 'fermer' }).length,
      lines: Array.from(
        sheet.querySelectorAll('.space-y-2 > div:first-child, kbd + span'),
        (line) => line.textContent,
      ),
    }).toEqual({
      english: false,
      heading: 1,
      close: 1,
      lines: [
        'Envoyer',
        'envoyer ou attendre',
        'nouvelle ligne',
        'nouvelle ligne',
        'Modifier',
        'couper la fin',
        'couper le début',
        'couper le mot',
        'coller',
        'Naviguer',
        'historique',
        'recherche inverse',
        'fin de ligne',
        'mot suivant',
      ],
    });
  });
});

function OrphanRichConsumer() {
  useComposer('OrphanRichConsumer');
  return null;
}

describe('Composer placeholder', () => {
  it('shows the placeholder in the empty editor and exposes it as aria-placeholder', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    render(
      <Composer.Root {...rootWords} editorAriaLabel="Message">
        <Composer.Editor {...editorWords} placeholder="Ask anything" />
      </Composer.Root>,
      { wrapper: FakeClock },
    );

    const prompt = await screen.findByRole('textbox', { name: 'Message' });
    expect(prompt).toHaveAttribute('aria-placeholder', 'Ask anything');
    await waitFor(() =>
      expect(prompt.querySelector('[data-placeholder]')).toHaveAttribute(
        'data-placeholder',
        'Ask anything',
      ),
    );
    expect(prompt).toHaveTextContent(/^$/);
  });

  it('hides the placeholder once the user types', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const user = userEvent.setup();
    render(
      <Composer.Root {...rootWords} editorAriaLabel="Message">
        <Composer.Editor {...editorWords} placeholder="Ask anything" />
      </Composer.Root>,
      { wrapper: FakeClock },
    );
    const prompt = await screen.findByRole('textbox', { name: 'Message' });
    await waitFor(() =>
      expect(prompt.querySelector('[data-placeholder]')).not.toBeNull(),
    );

    await user.click(prompt);
    await user.keyboard('hello');

    await waitFor(() =>
      expect(prompt.querySelector('[data-placeholder]')).toBeNull(),
    );
    expect(prompt).toHaveTextContent('hello');
  });

  it('updates the placeholder when the placeholder prop changes', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const view = render(
      <Composer.Root {...rootWords} editorAriaLabel="Message">
        <Composer.Editor {...editorWords} placeholder="Ask anything" />
      </Composer.Root>,
      { wrapper: FakeClock },
    );
    const prompt = await screen.findByRole('textbox', { name: 'Message' });
    await waitFor(() =>
      expect(prompt.querySelector('[data-placeholder]')).toHaveAttribute(
        'data-placeholder',
        'Ask anything',
      ),
    );

    view.rerender(
      <Composer.Root {...rootWords} editorAriaLabel="Message">
        <Composer.Editor {...editorWords} placeholder="Reply to the thread" />
      </Composer.Root>,
    );

    await waitFor(() =>
      expect(prompt).toHaveAttribute('aria-placeholder', 'Reply to the thread'),
    );
    await waitFor(() =>
      expect(prompt.querySelector('[data-placeholder]')).toHaveAttribute(
        'data-placeholder',
        'Reply to the thread',
      ),
    );
  });

  it('keeps the placeholder on a disabled editor', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    render(
      <Composer.Root {...rootWords} editorAriaLabel="Message" disabled>
        <Composer.Editor {...editorWords} placeholder="Ask anything" />
      </Composer.Root>,
      { wrapper: FakeClock },
    );

    const prompt = await screen.findByRole('textbox', { name: 'Message' });
    await waitFor(() =>
      expect(prompt.querySelector('[data-placeholder]')).toHaveAttribute(
        'data-placeholder',
        'Ask anything',
      ),
    );
  });
});

describe('Composer empty prompt', () => {
  it('submits an empty prompt for the host to decide', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const user = userEvent.setup();
    const submitted = vi.fn();

    render(
      <Composer.Root {...rootWords} onSubmit={submitted}>
        <Composer.Editor {...editorWords} />
      </Composer.Root>,
      { wrapper: FakeClock },
    );

    await user.click(screen.getByRole('textbox'));
    await user.keyboard('{Enter}');

    expect(submitted).toHaveBeenCalledOnce();
    expect(submitted.mock.calls[0]?.[0]).toMatchObject({
      prompt: '',
      persistedPrompt: '',
      items: [],
    });
  });

  it('emits an empty submission on Enter without recording history', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('{Enter}');

    expect(submissions()).toHaveTextContent('Mode: submitted');
    expect(submissions()).toHaveTextContent('Text: empty');

    await user.keyboard('{Control>}p{/Control}');
    const snapshot = screen.getByRole('region', {
      name: /rich composer snapshot/i,
    });
    expect(snapshot.textContent).toContain('Draft: ');
    expect(snapshot.textContent).toContain('Prepared: empty');
  });

  it('ignores Tab when there is no prompt content', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('{Tab}');

    expect(submissions()).toHaveTextContent('No submissions');
    const snapshot = screen.getByRole('region', {
      name: /rich composer snapshot/i,
    });
    expect(snapshot.textContent).toContain('Draft: ');
    expect(snapshot.textContent).toContain('Prepared: empty');
  });

  it('toggles keyboard shortcuts with ? only while the draft is empty', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt } = renderRichInput();

    await user.click(prompt);
    fireEditorKeyDown(prompt, { key: '?', code: 'Slash', shiftKey: true });

    expect(
      screen.getByRole('dialog', { name: /keyboard shortcuts/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('region', { name: /rich composer snapshot/i }),
    ).toHaveTextContent('Draft: ');

    fireEditorKeyDown(prompt, { key: '?', code: 'Slash', shiftKey: true });

    expect(
      screen.queryByRole('dialog', { name: /keyboard shortcuts/i }),
    ).not.toBeInTheDocument();

    await user.keyboard('alpha?');

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: alpha?');
    });
    expect(
      screen.queryByRole('dialog', { name: /keyboard shortcuts/i }),
    ).not.toBeInTheDocument();
  });

  it('inserts a newline with Shift+Enter and submits multiline text with Enter', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('alpha');
    await user.keyboard('{Shift>}{Enter}{/Shift}');
    await user.keyboard('beta');
    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i })
          .textContent,
      ).toContain('Draft: alpha\nbeta');
    });
    await user.keyboard('{Enter}');

    const latestSubmission = screen.getByRole('article', {
      name: /submission 1/i,
    });
    expect(latestSubmission.textContent).toContain('Text: alpha\nbeta');
    expect(latestSubmission.textContent).toContain('Expanded: alpha\nbeta');
  });

  it.each([
    ['Alt+Enter', { key: 'Enter', code: 'Enter', altKey: true }],
    ['Ctrl+J', { key: 'j', code: 'KeyJ', ctrlKey: true }],
    ['Ctrl+M', { key: 'm', code: 'KeyM', ctrlKey: true }],
  ])(
    'inserts a newline with %s and submits multiline text with Enter',
    async (_shortcut, keyEvent) => {
      using stack = new DisposableStack();
      stack.defer(cleanup);

      const { user, prompt, submissions } = renderRichInput();

      await user.click(prompt);
      await user.keyboard('alpha');
      fireEditorKeyDown(prompt, keyEvent);

      await waitFor(() => {
        expect(
          screen.getByRole('region', { name: /rich composer snapshot/i })
            .textContent,
        ).toContain('Draft: alpha\n');
      });
      expect(submissions()).toHaveTextContent('No submissions');

      await user.keyboard('beta');
      await waitFor(() => {
        expect(
          screen.getByRole('region', { name: /rich composer snapshot/i })
            .textContent,
        ).toContain('Draft: alpha\nbeta');
      });
      await user.keyboard('{Enter}');

      const latestSubmission = screen.getByRole('article', {
        name: /submission 1/i,
      });
      expect(latestSubmission.textContent).toContain('Text: alpha\nbeta');
      expect(latestSubmission.textContent).toContain('Expanded: alpha\nbeta');
    },
  );

  it('keeps a plain prompt editable when Tab is pressed while idle', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('do not submit with tab');
    await user.keyboard('{Tab}');

    expect(submissions()).toHaveTextContent('No submissions');
    expect(
      screen.getByRole('region', { name: /rich composer snapshot/i }),
    ).toHaveTextContent('Draft: do not submit with tab');
  });

  it('does not submit a remote-image-only prompt on Shift+Enter', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();

    await user.click(screen.getByRole('button', { name: /add remote image/i }));
    await user.click(prompt);
    await user.keyboard('{Shift>}{Enter}{/Shift}');

    expect(submissions()).toHaveTextContent('No submissions');
    expect(screen.getByText(REMOTE_IMAGE_URL)).toBeInTheDocument();
  });
});

describe('Composer slash and mention behavior', () => {
  it('parses Composer custom prompt names with their prompts namespace', () => {
    const slashCommands = [
      {
        trigger: '/',
        id: 'cmd-prompts-recent',
        value: 'prompts:recent',
        atomic: false,
        label: 'Recent',
        detail: 'List recent chats',
        supportsArgs: true,
        expandsTo: 'List the latest conversations.',
      },
    ];
    const state = createComposerState({
      commandTriggers: COMMAND_TRIGGERS,
      text: '/prompts:recent from today',
      slashCommands,
    });

    expect(
      prepareComposerPayload(state, slashCommands, COMMAND_TRIGGERS),
    ).toMatchObject({
      mode: 'command-with-args',
      command: 'prompts:recent',
      args: 'from today',
      prompt: 'List the latest conversations.\n\nfrom today',
      persistedPrompt: '/prompts:recent from today',
      historyPrompt: 'List the latest conversations.\n\nfrom today',
    });
  });

  it('expands a custom prompt before submission and stores that snapshot in history', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const slashCommands = [
      {
        trigger: '/',
        id: 'cmd-prompts-recent',
        value: 'prompts:recent',
        atomic: false,
        label: 'Recent',
        detail: 'List recent chats',
        supportsArgs: true,
        expandsTo: 'List the latest conversations.',
      },
    ];
    const { user, prompt, submissions } = renderRichInput({ slashCommands });

    await user.click(prompt);
    await user.keyboard('/prompts:recent from today');
    await user.keyboard('{Enter}');

    expect(submissions()).toHaveTextContent('Text: /prompts:recent from today');
    expect(submissions()).toHaveTextContent(
      'Expanded: List the latest conversations. from today',
    );

    await user.click(prompt);
    await user.keyboard('working draft');
    placeCursorAtStart(prompt);
    fireEditorKeyDown(prompt, { key: 'ArrowUp', code: 'ArrowUp' });

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: List the latest conversations. from today');
    });
  });

  it('offers slash commands after words and keeps the completed token editable', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('hello /pla');

    await waitFor(() => {
      expect(prompt).toHaveTextContent('hello /pla');
      expect(
        within(screen.getByRole('listbox', { name: /suggestions/i })).getByText(
          '/plan',
        ),
      ).toBeInTheDocument();
    });

    await user.keyboard('{Tab}');
    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: hello /plan');
    });

    await user.keyboard('now');
    await user.keyboard('{Enter}');

    expect(submissions()).toHaveTextContent('Command: none');
    expect(submissions()).toHaveTextContent('Text: hello /plan now');
  });

  it('offers slash commands after a newline', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('first line{Shift>}{Enter}{/Shift}/pla');

    await waitFor(() => {
      expect(
        within(screen.getByRole('listbox', { name: /suggestions/i })).getByText(
          '/plan',
        ),
      ).toBeInTheDocument();
    });

    await user.keyboard('{Tab}');

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent(/Draft:\s*first line\s*\/plan/);
    });
  });

  it('moves slash suggestions with Ctrl+N before completing the selected command', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('/');
    await waitFor(() => {
      expect(
        screen.getByRole('listbox', { name: /suggestions/i }),
      ).toBeInTheDocument();
    });

    await user.keyboard('{Control>}n{/Control}');
    await user.keyboard('{Tab}');

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: /plan ');
    });
  });

  it('moves slash suggestions with ArrowDown before completing the selected command', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('/');
    await waitFor(() => {
      expect(
        screen.getByRole('listbox', { name: /suggestions/i }),
      ).toBeInTheDocument();
    });

    await user.keyboard('{ArrowDown}');
    await user.keyboard('{Enter}');

    expect(submissions()).toHaveTextContent('No submissions');
    expect(
      screen.getByRole('region', { name: /rich composer snapshot/i }),
    ).toHaveTextContent('Draft: /plan ');
  });

  it('scrolls the keyboard-selected suggestion into view', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    const scrollIntoView = vi.fn();
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: scrollIntoView,
    });

    try {
      const { user, prompt } = renderRichInput();

      await user.click(prompt);
      await user.keyboard('/');
      await screen.findByRole('listbox', {
        name: /suggestions/i,
      });
      scrollIntoView.mockClear();

      await user.keyboard('{ArrowDown}');

      await waitFor(() => {
        expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });
      });
    } finally {
      if (originalScrollIntoView) {
        Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
          configurable: true,
          value: originalScrollIntoView,
        });
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
      }
    }
  });

  it('completes the clicked slash suggestion instead of the highlighted one', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('/');
    await waitFor(() => {
      expect(
        screen.getByRole('listbox', { name: /suggestions/i }),
      ).toBeInTheDocument();
    });

    await user.click(
      within(screen.getByRole('listbox', { name: /suggestions/i })).getByRole(
        'option',
        { name: /\/diff show the current diff/i },
      ),
    );

    expect(submissions()).toHaveTextContent('No submissions');
    expect(
      screen.getByRole('region', { name: /rich composer snapshot/i }),
    ).toHaveTextContent('Draft: /diff ');
  });

  it('hides hidden and disabled slash commands from suggestions', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('/');
    await waitFor(() => {
      expect(
        screen.getByRole('listbox', { name: /suggestions/i }),
      ).toBeInTheDocument();
    });

    const listbox = screen.getByRole('listbox', {
      name: /suggestions/i,
    });
    expect(within(listbox).getByText('/review')).toBeInTheDocument();
    expect(within(listbox).queryByText('/debug')).not.toBeInTheDocument();
    expect(within(listbox).queryByText('/labs')).not.toBeInTheDocument();
  });

  it('matches slash aliases and completes the canonical command', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('/inspect');
    await waitFor(() => {
      expect(
        within(screen.getByRole('listbox', { name: /suggestions/i })).getByText(
          '/review',
        ),
      ).toBeInTheDocument();
    });

    await user.keyboard('{Enter}');

    expect(submissions()).toHaveTextContent('No submissions');
    expect(
      screen.getByRole('region', { name: /rich composer snapshot/i }),
    ).toHaveTextContent('Draft: /review ');
  });

  it('matches slash search terms and completes the canonical command', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('/code');
    await waitFor(() => {
      expect(
        within(screen.getByRole('listbox', { name: /suggestions/i })).getByText(
          '/review',
        ),
      ).toBeInTheDocument();
    });

    await user.keyboard('{Tab}');

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: /review ');
    });
  });

  it('runs hidden slash commands only when typed explicitly', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('/debug');

    expect(
      screen.queryByRole('listbox', { name: /suggestions/i }),
    ).not.toBeInTheDocument();

    await user.keyboard('{Enter}');

    await waitFor(() => {
      expect(submissions()).toHaveTextContent('Mode: command');
    });
    expect(submissions()).toHaveTextContent('Command: debug');
    expect(
      screen.getByRole('region', { name: /rich composer snapshot/i }),
    ).toHaveTextContent('Prepared: empty');
  });

  it('rejects disabled slash commands as unknown', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('/labs');
    await user.keyboard('{Enter}');

    expect(submissions()).toHaveTextContent('No submissions');
    expect(
      screen.getByRole('region', { name: /rich composer snapshot/i }),
    ).toHaveTextContent('Draft: /labs');
    expect(
      screen.getByText(/unrecognized command: \/labs/i),
    ).toBeInTheDocument();
  });

  it('dismisses the slash popup with Escape without clearing the draft', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('hello /pla');
    await waitFor(() => {
      expect(
        screen.getByRole('listbox', { name: /suggestions/i }),
      ).toBeInTheDocument();
    });

    await user.keyboard('{Escape}');

    expect(
      screen.queryByRole('listbox', { name: /suggestions/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole('region', { name: /rich composer snapshot/i }),
    ).toHaveTextContent('Draft: hello /pla');
  });

  it('types a second slash instead of accepting the active suggestion', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('hello /pla');
    await waitFor(() => {
      expect(
        screen.getByRole('listbox', { name: /suggestions/i }),
      ).toBeInTheDocument();
    });

    await user.keyboard('/');

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: hello /pla/');
    });
    expect(
      screen.queryByRole('listbox', { name: /suggestions/i }),
    ).not.toBeInTheDocument();
  });

  it('completes a selected leading slash command with Enter', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('/rev');
    await waitFor(() => {
      expect(
        screen.getByRole('listbox', { name: /suggestions/i }),
      ).toBeInTheDocument();
    });

    await user.keyboard('{Enter}');

    expect(submissions()).toHaveTextContent('No submissions');
    expect(
      screen.getByRole('region', { name: /rich composer snapshot/i }),
    ).toHaveTextContent('Draft: /review ');
  });

  it('submits a leading-space slash command as plain text', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, submissions } = renderRichInput({
      initialText: ' /diff',
    });

    await user.click(screen.getByRole('button', { name: /submit prompt/i }));

    expect(submissions()).toHaveTextContent('Mode: submitted');
    expect(submissions()).toHaveTextContent('Command: none');
    expect(submissions()).toHaveTextContent('Text: /diff');
  });

  it('submits a path-like leading slash as plain text', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('/Users/ezzabuzaid/project');
    await user.keyboard('{Enter}');

    await waitFor(() => {
      expect(submissions()).toHaveTextContent('Mode: submitted');
    });
    expect(submissions()).toHaveTextContent('Command: none');
    expect(submissions()).toHaveTextContent('Text: /Users/ezzabuzaid/project');
  });

  it('submits a single-segment absolute path as plain text', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('/tmp');
    await user.keyboard('{Enter}');

    await waitFor(() => {
      expect(submissions()).toHaveTextContent('Mode: submitted');
    });
    expect(submissions()).toHaveTextContent('Command: none');
    expect(submissions()).toHaveTextContent('Text: /tmp');
    expect(
      screen.queryByText(/unrecognized command: \/tmp/i),
    ).not.toBeInTheDocument();
  });

  it('submits slash-space text as a plain prompt', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('/ diff');
    await user.keyboard('{Enter}');

    await waitFor(() => {
      expect(submissions()).toHaveTextContent('Mode: submitted');
    });
    expect(submissions()).toHaveTextContent('Command: none');
    expect(submissions()).toHaveTextContent('Text: / diff');
  });

  it('completes but does not run embedded slash text with Enter', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('hello /dif');
    await waitFor(() => {
      expect(
        screen.getByRole('listbox', { name: /suggestions/i }),
      ).toBeInTheDocument();
    });

    await user.keyboard('{Enter}');

    expect(submissions()).toHaveTextContent('No submissions');
    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: hello /diff ');
    });
  });

  it('inserts @ mentions anywhere and submits them as structured items', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('inspect @fro');
    await user.keyboard('{Tab}');
    await user.keyboard('soon');
    await user.keyboard('{Enter}');

    expect(submissions()).toHaveTextContent('item:@frontend');
  });

  it('offers mention candidates after a newline', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('first line{Shift>}{Enter}{/Shift}@fro');

    await waitFor(() => {
      expect(
        within(screen.getByRole('listbox', { name: /suggestions/i })).getByText(
          '@frontend',
        ),
      ).toBeInTheDocument();
    });

    await user.keyboard('{Tab}');

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent(/Draft:\s*first line\s*@frontend/);
    });
  });

  it('moves mention suggestions with ArrowDown before inserting the selected candidate', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('open @');
    await user.keyboard('{ArrowDown}');
    await user.keyboard('{Tab}');

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: open @dashboards ');
    });
  });

  it('inserts the clicked mention suggestion instead of the highlighted one', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('open @');
    await user.keyboard('{ArrowDown}');

    await user.click(
      within(screen.getByRole('listbox', { name: /suggestions/i })).getByRole(
        'option',
        { name: /@frontend/i },
      ),
    );

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: open @frontend ');
    });
  });

  it('inserts $ skill mentions anywhere and submits them as skill items', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('use $react');
    await user.keyboard('{Tab}');
    await user.keyboard('here');
    await user.keyboard('{Enter}');

    expect(submissions()).toHaveTextContent('item:$react-test');
  });

  it('submits an unmatched mention query as literal prompt text with Enter', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('inspect @missing');
    await user.keyboard('{Enter}');

    expect(submissions()).toHaveTextContent('Mode: submitted');
    expect(submissions()).toHaveTextContent('Text: inspect @missing');
    expect(submissions()).not.toHaveTextContent('mention:');
  });

  it('dismisses the mention popup with Escape and keeps the literal query', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('open @');
    await waitFor(() => {
      expect(
        screen.getByRole('listbox', { name: /suggestions/i }),
      ).toBeInTheDocument();
    });

    await user.keyboard('{Escape}');

    await waitFor(() => {
      expect(
        screen.queryByRole('listbox', { name: /suggestions/i }),
      ).not.toBeInTheDocument();
    });
    expect(
      screen.getByRole('region', { name: /rich composer snapshot/i }),
    ).toHaveTextContent('Draft: open @');

    await user.keyboard('fro now');
    await user.keyboard('{Enter}');

    expect(submissions()).toHaveTextContent('Text: open @fro now');
    expect(submissions()).not.toHaveTextContent('mention:');
  });

  it('shows all matching mention kinds without scope tabs', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('open @');

    await waitFor(() => {
      const listbox = screen.getByRole('listbox', {
        name: /suggestions/i,
      });
      expect(
        within(listbox).getByText('@apps/frontend/src/app/routes/Layout.tsx'),
      ).toBeInTheDocument();
      expect(within(listbox).getByText('@frontend')).toBeInTheDocument();
      expect(within(listbox).getByText('@dashboards')).toBeInTheDocument();
      expect(
        within(listbox).queryByRole('button', {
          name: /filesystem|tools|all/i,
        }),
      ).not.toBeInTheDocument();
    });
  });

  it('refreshes an open mention popup when the host provides async candidates', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const user = userEvent.setup();
    const withoutFileCandidates = MENTION_CANDIDATES.filter(
      (candidate) => candidate.id !== 'file-layout',
    );
    const { rerender } = render(
      <RichInputScenario mentionCandidates={withoutFileCandidates} />,
      { wrapper: FakeClock },
    );
    const prompt = screen.getByRole<HTMLElement>('textbox', {
      name: /rich prompt composer/i,
    });

    await user.click(prompt);
    await user.keyboard('open @Layout');

    const emptyListbox = screen.getByRole('listbox', {
      name: /suggestions/i,
    });
    expect(emptyListbox).toHaveTextContent('no matches');
    expect(
      within(emptyListbox).queryByText(
        '@apps/frontend/src/app/routes/Layout.tsx',
      ),
    ).not.toBeInTheDocument();

    rerender(<RichInputScenario mentionCandidates={MENTION_CANDIDATES} />);

    await waitFor(() => {
      expect(
        within(screen.getByRole('listbox', { name: /suggestions/i })).getByText(
          '@apps/frontend/src/app/routes/Layout.tsx',
        ),
      ).toBeInTheDocument();
    });

    await user.keyboard('{Tab}');
    await user.keyboard('please');
    await user.keyboard('{Enter}');

    expect(
      screen.getByRole('region', { name: /submission log/i }),
    ).toHaveTextContent('item:@apps/frontend/src/app/routes/Layout.tsx');
  });

  it('keeps app mentions directly available from @', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('open @dash');

    await waitFor(() => {
      expect(
        within(screen.getByRole('listbox', { name: /suggestions/i })).getByText(
          '@dashboards',
        ),
      ).toBeInTheDocument();
    });

    await user.keyboard('{Tab}');
    await user.keyboard('soon');
    await user.keyboard('{Enter}');

    expect(submissions()).toHaveTextContent('item:@dashboards');
  });

  it('keeps slash commands composable while a task is running', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput({
      isTaskRunning: true,
    });

    await user.click(prompt);
    await user.keyboard('/dif');

    await waitFor(() => {
      expect(
        within(screen.getByRole('listbox', { name: /suggestions/i })).getByText(
          '/diff',
        ),
      ).toBeInTheDocument();
    });

    await user.keyboard('{Enter}');

    expect(submissions()).toHaveTextContent('No submissions');
    expect(
      screen.getByRole('region', { name: /rich composer snapshot/i }),
    ).toHaveTextContent('Draft: /diff ');
  });

  it('preserves an unknown leading slash command and shows an inline error', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('/unknown inspect this patch');
    await user.keyboard('{Enter}');

    expect(submissions()).toHaveTextContent('No submissions');
    expect(
      screen.getByRole('region', { name: /rich composer snapshot/i }),
    ).toHaveTextContent('Draft: /unknown inspect this patch');
    expect(
      screen.getByText(/unrecognized command: \/unknown/i),
    ).toBeInTheDocument();
  });

  it('announces an inline error to assistive technology', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('/unknown inspect this patch');
    await user.keyboard('{Enter}');

    expect(screen.getByRole('alert')).toHaveTextContent(
      /unrecognized command: \/unknown/i,
    );
  });

  it('submits slash command args with accepted mentions as structured items', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('/review @fro');
    await user.keyboard('{Tab}');
    await user.keyboard('please');
    await user.keyboard('{Enter}');

    await waitFor(() => {
      expect(submissions()).toHaveTextContent('Mode: command-with-args');
    });
    expect(submissions()).toHaveTextContent('Command: review');
    expect(submissions()).toHaveTextContent('Args: @frontend please');
    expect(submissions()).toHaveTextContent('item:@frontend');
  });

  it('submits slash command args with expanded large paste content', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();
    const placeholder = `[Pasted Content ${Array.from(LARGE_PASTE).length} chars]`;

    await user.click(prompt);
    await user.keyboard('/review ');
    await user.click(
      screen.getByRole('button', { name: /insert large paste/i }),
    );
    await user.click(screen.getByRole('button', { name: /submit prompt/i }));

    await waitFor(() => {
      expect(submissions()).toHaveTextContent('Mode: command-with-args');
    });
    expect(submissions()).toHaveTextContent('Command: review');
    expect(submissions()).toHaveTextContent('Args: -- batch 1');
    expect(submissions()).toHaveTextContent(`Text: /review ${placeholder}`);
    expect(submissions()).toHaveTextContent('CREATE TABLE invoices');
  });

  it('keeps slash commands composable after the running prop changes', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();

    await user.click(screen.getByRole('button', { name: /toggle running/i }));
    await user.click(prompt);
    await user.keyboard('/dif');

    await waitFor(() => {
      expect(
        within(screen.getByRole('listbox', { name: /suggestions/i })).getByText(
          '/diff',
        ),
      ).toBeInTheDocument();
    });

    await user.keyboard('{Enter}');

    expect(submissions()).toHaveTextContent('No submissions');
    expect(
      screen.getByRole('region', { name: /rich composer snapshot/i }),
    ).toHaveTextContent('Draft: /diff ');
  });
});

describe('Composer editing shortcuts', () => {
  it('leaves select-all shortcuts in nested text inputs to the browser', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const user = userEvent.setup();
    render(
      <Composer.Root {...rootWords}>
        <input
          aria-label="Annotation comment"
          defaultValue="Question the market constraint"
        />
        <Composer.Editor {...editorWords} />
      </Composer.Root>,
      { wrapper: FakeClock },
    );
    const comment = screen.getByRole('textbox', {
      name: /annotation comment/i,
    });
    if (!(comment instanceof HTMLInputElement)) {
      throw new Error('The annotation comment is not an <input>.');
    }

    await user.click(comment);
    comment.setSelectionRange(comment.value.length, comment.value.length);
    await user.keyboard('{Control>}a{/Control}');

    expect(comment).toHaveFocus();
    expect(comment.selectionStart).toBe(0);
    expect(comment.selectionEnd).toBe(comment.value.length);
  });

  it('replaces the whole prompt after select-all instead of inserting at the start', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('replace everything');
    await user.keyboard('{Control>}a{/Control}');
    await user.keyboard('replacement');

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: replacement');
    });
    expect(prompt).toHaveTextContent('replacement');
    expect(prompt).not.toHaveTextContent('replace everything');
  });

  it('replaces a structured prompt with atoms after select-all', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt } = renderRichInput({
      initialText: '/review @frontend Please inspect this patch',
      initialRemoteImageUrls: [REMOTE_IMAGE_URL],
    });

    await user.click(prompt);
    await user.keyboard('{Control>}a{/Control}');
    await user.keyboard('replacement');

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: replacement');
    });
    expect(prompt).toHaveTextContent('replacement');
    expect(prompt).not.toHaveTextContent('/review');
    expect(prompt).not.toHaveTextContent('@frontend');
  });

  it('clears the prompt after select-all delete', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('Hello');
    await user.keyboard('{Control>}a{/Control}');
    await user.keyboard('{Delete}');

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: ');
    });
    expect(prompt).toHaveTextContent('');
    expect(submissions()).toHaveTextContent('No submissions');

    const selection = document.getSelection();
    expect(selection?.toString()).toBe('');
    expect(selection?.isCollapsed).toBe(true);
    expect(
      selection?.anchorNode ? prompt.contains(selection.anchorNode) : false,
    ).toBe(true);
  });

  it('kills text to the end of the line and yanks it back', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('alpha beta gamma');
    placeCursorAfterText(prompt, 'alpha ');
    fireEditorKeyDown(prompt, { key: 'k', code: 'KeyK', ctrlKey: true });

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: alpha ');
    });

    fireEditorKeyDown(prompt, { key: 'y', code: 'KeyY', ctrlKey: true });

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: alpha beta gamma');
    });
  });

  it('kills text to the start of the line and yanks it back', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('first line{Shift>}{Enter}{/Shift}alpha beta gamma');
    placeCursorAfterText(prompt, 'alpha beta ');
    fireEditorKeyDown(prompt, { key: 'u', code: 'KeyU', ctrlKey: true });

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent(/Draft:\s*first line\s+gamma/);
    });

    fireEditorKeyDown(prompt, { key: 'y', code: 'KeyY', ctrlKey: true });

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent(/Draft:\s*first line\s+alpha beta gamma/);
    });
  });

  it('moves to the end of the current line with Ctrl+E', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('first line{Shift>}{Enter}{/Shift}alpha beta gamma');
    placeCursorAfterText(prompt, 'alpha ');
    await fireEditorKeyDownSettled(prompt, {
      key: 'e',
      code: 'KeyE',
      ctrlKey: true,
    });
    await user.keyboard('!');

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent(/Draft:\s*first line\s+alpha beta gamma!/);
    });
  });

  it('kills the previous word with Ctrl+W and yanks it back', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('alpha beta gamma  ');
    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i })
          .textContent,
      ).toContain('Draft: alpha beta gamma  ');
    });
    fireEditorKeyDown(prompt, { key: 'w', code: 'KeyW', ctrlKey: true });

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i })
          .textContent,
      ).toContain('Draft: alpha beta ');
    });

    fireEditorKeyDown(prompt, { key: 'y', code: 'KeyY', ctrlKey: true });

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i })
          .textContent,
      ).toContain('Draft: alpha beta gamma  ');
    });
  });

  it('moves by word with Alt+B and Alt+F', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('alpha beta gamma');
    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i })
          .textContent,
      ).toContain('Draft: alpha beta gamma');
    });

    fireEditorKeyDown(prompt, { key: 'b', code: 'KeyB', altKey: true });
    await user.keyboard('!');

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i })
          .textContent,
      ).toContain('Draft: alpha beta !gamma');
    });

    fireEditorKeyDown(prompt, { key: 'f', code: 'KeyF', altKey: true });
    await user.keyboard('?');

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i })
          .textContent,
      ).toContain('Draft: alpha beta !gamma?');
    });
  });

  it('yanks a backward-killed mention atom as a structured item', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('ask @fro');
    await user.keyboard('{Tab}');
    fireEditorKeyDown(prompt, { key: 'w', code: 'KeyW', ctrlKey: true });

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i })
          .textContent,
      ).toContain('Draft: ask ');
    });

    fireEditorKeyDown(prompt, { key: 'y', code: 'KeyY', ctrlKey: true });
    await user.keyboard('{Enter}');

    await waitFor(() => {
      expect(submissions()).toHaveTextContent('item:@frontend');
    });
    expect(submissions()).toHaveTextContent('Text: ask @frontend');
  });

  it('yanks killed structured atoms back as submission items', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();
    const placeholder = `[Pasted Content ${Array.from(LARGE_PASTE).length} chars]`;

    await user.click(prompt);
    await user.keyboard('keep @fro');
    await user.keyboard('{Tab}');
    await user.upload(
      screen.getByLabelText('Attach media files'),
      new File(['local'], 'attached.png', { type: 'image/png' }),
    );
    fireEvent.paste(prompt, {
      clipboardData: {
        files: [new File(['png'], 'clipboard.png', { type: 'image/png' })],
        getData: () => '',
      },
    });
    await user.click(
      screen.getByRole('button', { name: /insert large paste/i }),
    );
    await user.click(screen.getByRole('button', { name: /insert rich link/i }));
    await user.keyboard(' tail');

    await waitFor(() => {
      const snapshot = screen.getByRole('region', {
        name: /rich composer snapshot/i,
      });
      expect(snapshot).toHaveTextContent('Draft: keep @frontend');
      expect(snapshot).toHaveTextContent('[Image #1]');
      expect(snapshot).toHaveTextContent(placeholder);
      expect(snapshot).toHaveTextContent('openai/composer');
    });
    expect(
      await screen.findByRole('button', { name: 'Remove [Image #2]' }),
    ).toBeInTheDocument();

    placeCursorAfterText(prompt, 'keep ');
    fireEditorKeyDown(prompt, { key: 'k', code: 'KeyK', ctrlKey: true });

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: keep ');
    });
    expect(
      screen.queryByRole('list', { name: /attached files/i }),
    ).not.toBeInTheDocument();

    fireEditorKeyDown(prompt, { key: 'y', code: 'KeyY', ctrlKey: true });

    await waitFor(() => {
      const snapshot = screen.getByRole('region', {
        name: /rich composer snapshot/i,
      });
      expect(snapshot).toHaveTextContent('Draft: keep @frontend');
      expect(snapshot).toHaveTextContent('[Image #1]');
      expect(snapshot).toHaveTextContent('[Image #2]');
      expect(snapshot).toHaveTextContent(placeholder);
      expect(snapshot).toHaveTextContent('openai/composer');
      expect(snapshot).toHaveTextContent('tail');
    });
    expect(
      await screen.findByRole('img', { name: '[Image #2]' }),
    ).toHaveAttribute('title', 'clipboard.png');

    await user.click(screen.getByRole('button', { name: /submit prompt/i }));

    await waitFor(() => {
      expect(submissions()).toHaveTextContent('Text: keep @frontend');
    });
    expect(submissions()).toHaveTextContent('item:@frontend');
    expect(submissions()).toHaveTextContent('image:attached.png:5');
    expect(submissions()).toHaveTextContent('image:clipboard.png:3');
    expect(submissions()).toHaveTextContent(
      'rich_link:openai/composer:https://github.com/openai/composer',
    );
  });

  it('yanks backward-killed structured atoms back as submission items', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();
    const placeholder = `[Pasted Content ${Array.from(LARGE_PASTE).length} chars]`;

    await user.click(prompt);
    await user.keyboard('keep @fro');
    await user.keyboard('{Tab}');
    await user.upload(
      screen.getByLabelText('Attach media files'),
      new File(['local'], 'attached.png', { type: 'image/png' }),
    );
    await user.click(
      screen.getByRole('button', { name: /insert large paste/i }),
    );
    await user.click(screen.getByRole('button', { name: /insert rich link/i }));
    await user.keyboard(' tail');

    await waitFor(() => {
      const snapshot = screen.getByRole('region', {
        name: /rich composer snapshot/i,
      });
      expect(snapshot).toHaveTextContent('Draft: keep @frontend');
      expect(snapshot).toHaveTextContent('[Image #1]');
      expect(snapshot).toHaveTextContent(placeholder);
      expect(snapshot).toHaveTextContent('openai/composer');
      expect(snapshot).toHaveTextContent('tail');
    });

    placeCursorBeforeText(prompt, ' tail');
    fireEditorKeyDown(prompt, { key: 'u', code: 'KeyU', ctrlKey: true });

    await waitFor(() => {
      const snapshot = screen.getByRole('region', {
        name: /rich composer snapshot/i,
      });
      expect(snapshot).not.toHaveTextContent('@frontend');
      expect(snapshot).not.toHaveTextContent('[Image #1]');
      expect(snapshot).not.toHaveTextContent(placeholder);
      expect(snapshot).toHaveTextContent('Draft: tail');
    });

    fireEditorKeyDown(prompt, { key: 'y', code: 'KeyY', ctrlKey: true });

    await waitFor(() => {
      const snapshot = screen.getByRole('region', {
        name: /rich composer snapshot/i,
      });
      expect(snapshot).toHaveTextContent('Draft: keep @frontend');
      expect(snapshot).toHaveTextContent('[Image #1]');
      expect(snapshot).toHaveTextContent(placeholder);
      expect(snapshot).toHaveTextContent('openai/composer');
      expect(snapshot).toHaveTextContent('tail');
    });

    await user.click(screen.getByRole('button', { name: /submit prompt/i }));

    await waitFor(() => {
      expect(submissions()).toHaveTextContent('Text: keep @frontend');
    });
    expect(submissions()).toHaveTextContent('item:@frontend');
    expect(submissions()).toHaveTextContent('image:attached.png:5');
    expect(submissions()).toHaveTextContent(
      'rich_link:openai/composer:https://github.com/openai/composer',
    );
  });

  it('preserves the kill buffer after submitting and yanks into the cleared prompt', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('alpha beta');
    placeCursorAfterText(prompt, 'alpha ');
    fireEditorKeyDown(prompt, { key: 'k', code: 'KeyK', ctrlKey: true });

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: alpha ');
    });

    await user.keyboard('{Enter}');

    expect(submissions()).toHaveTextContent('Text: alpha');
    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Prepared: empty');
    });

    await user.keyboard('{Control>}y{/Control}');

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: beta');
    });
  });

  it('preserves the kill buffer after a leading command clears the prompt', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('beta');
    placeCursorBeforeText(prompt, 'beta');
    fireEditorKeyDown(prompt, { key: 'k', code: 'KeyK', ctrlKey: true });

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Prepared: empty');
    });

    await user.keyboard('/diff');
    await waitFor(() => {
      expect(
        within(screen.getByRole('listbox', { name: /suggestions/i })).getByText(
          '/diff',
        ),
      ).toBeInTheDocument();
    });
    await user.keyboard('{Enter}');

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: /diff ');
    });
    await user.keyboard('{Enter}');

    await waitFor(() => {
      expect(submissions()).toHaveTextContent('Mode: command');
    });
    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Prepared: empty');
    });

    await user.keyboard('{Control>}y{/Control}');

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: beta');
    });
  });

  it('places the cursor at the end of restored initial text after reset', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt } = renderRichInput({ initialText: 'seed' });

    await user.click(prompt);
    await user.keyboard('{Control>}a{/Control}');
    await user.keyboard('changed');
    await user.click(
      screen.getByRole('button', { name: /reset rich prompt/i }),
    );
    await user.keyboard('!');

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: seed!');
    });
  });

  it('preserves the kill buffer across reset and yanks at the restored end', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt } = renderRichInput({ initialText: 'seed ' });

    await user.click(prompt);
    await user.keyboard('beta');
    placeCursorAfterText(prompt, 'seed ');
    fireEditorKeyDown(prompt, { key: 'k', code: 'KeyK', ctrlKey: true });

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: seed ');
    });

    await user.click(
      screen.getByRole('button', { name: /reset rich prompt/i }),
    );
    await user.keyboard('{Control>}y{/Control}');

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: seed beta');
    });
  });
});

describe('Composer history behavior', () => {
  it('navigates recalled prompts with ArrowUp and ArrowDown', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('first prompt');
    fireEditorKeyDown(prompt, { key: 'Enter', code: 'Enter' });
    await user.keyboard('second prompt');
    fireEditorKeyDown(prompt, { key: 'Enter', code: 'Enter' });
    await user.keyboard('working draft');

    placeCursorAtStart(prompt);
    fireEditorKeyDown(prompt, { key: 'ArrowUp', code: 'ArrowUp' });

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: second prompt');
    });

    fireEditorKeyDown(prompt, { key: 'ArrowUp', code: 'ArrowUp' });

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: first prompt');
    });

    fireEditorKeyDown(prompt, { key: 'ArrowDown', code: 'ArrowDown' });

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: second prompt');
    });
  });

  it('restores the in-progress draft after recalling history with ArrowUp', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('submitted prompt');
    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: submitted prompt');
    });
    fireEditorKeyDown(prompt, { key: 'Enter', code: 'Enter' });
    await waitFor(() => {
      expect(submissions()).toHaveTextContent('Text: submitted prompt');
    });
    await user.keyboard('first line{Shift>}{Enter}{/Shift}second line');
    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent(/Draft:\s*first line\s+second line/);
    });

    placeCursorAtStart(prompt);
    fireEditorKeyDown(prompt, { key: 'ArrowUp', code: 'ArrowUp' });

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: submitted prompt');
    });

    fireEditorKeyDown(prompt, { key: 'ArrowDown', code: 'ArrowDown' });

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent(/Draft:\s*first line\s+second line/);
    });
  });

  it('navigates recalled prompts with Ctrl+P and Ctrl+N', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('first prompt');
    fireEditorKeyDown(prompt, { key: 'Enter', code: 'Enter' });
    await user.keyboard('second prompt');
    fireEditorKeyDown(prompt, { key: 'Enter', code: 'Enter' });
    await user.keyboard('working draft');

    fireEditorKeyDown(prompt, { key: 'p', code: 'KeyP', ctrlKey: true });

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: second prompt');
    });

    fireEditorKeyDown(prompt, { key: 'p', code: 'KeyP', ctrlKey: true });

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: first prompt');
    });

    fireEditorKeyDown(prompt, { key: 'n', code: 'KeyN', ctrlKey: true });

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: second prompt');
    });
  });

  it('restores a matching prompt with reverse history search', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('alpha prompt');
    fireEditorKeyDown(prompt, { key: 'Enter', code: 'Enter' });
    await user.keyboard('beta database prompt');
    fireEditorKeyDown(prompt, { key: 'Enter', code: 'Enter' });
    await user.keyboard('working draft');
    fireEditorKeyDown(prompt, { key: 'r', code: 'KeyR', ctrlKey: true });

    expect(screen.getByText(/reverse-i-search:/i)).toBeInTheDocument();

    for (const key of ['d', 'a', 't', 'a']) {
      fireEditorKeyDown(prompt, { key, code: `Key${key.toUpperCase()}` });
    }

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: beta database prompt');
    });
    expect(screen.getByText('data')).toBeInTheDocument();

    fireEditorKeyDown(prompt, { key: 'Enter', code: 'Enter' });

    expect(screen.queryByText(/reverse-i-search:/i)).not.toBeInTheDocument();
    expect(
      screen.getByRole('region', { name: /rich composer snapshot/i }),
    ).toHaveTextContent('Draft: beta database prompt');
  });

  it('cycles reverse history search matches with Ctrl+R and Ctrl+S', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('alpha database prompt');
    fireEditorKeyDown(prompt, { key: 'Enter', code: 'Enter' });
    await user.keyboard('beta database prompt');
    fireEditorKeyDown(prompt, { key: 'Enter', code: 'Enter' });
    await user.keyboard('gamma database prompt');
    fireEditorKeyDown(prompt, { key: 'Enter', code: 'Enter' });
    await user.keyboard('working draft');
    fireEditorKeyDown(prompt, { key: 'r', code: 'KeyR', ctrlKey: true });

    for (const key of ['d', 'a', 't', 'a', 'b', 'a', 's', 'e']) {
      fireEditorKeyDown(prompt, { key, code: `Key${key.toUpperCase()}` });
    }

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: gamma database prompt');
    });

    fireEditorKeyDown(prompt, { key: 'r', code: 'KeyR', ctrlKey: true });

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: beta database prompt');
    });

    fireEditorKeyDown(prompt, { key: 's', code: 'KeyS', ctrlKey: true });

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: gamma database prompt');
    });
  });

  it('cancels reverse history search back to the pre-search draft', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('alpha prompt');
    fireEditorKeyDown(prompt, { key: 'Enter', code: 'Enter' });
    await user.keyboard('beta database prompt');
    fireEditorKeyDown(prompt, { key: 'Enter', code: 'Enter' });
    await user.keyboard('working draft');
    fireEditorKeyDown(prompt, { key: 'r', code: 'KeyR', ctrlKey: true });

    for (const key of ['d', 'a', 't', 'a']) {
      fireEditorKeyDown(prompt, { key, code: `Key${key.toUpperCase()}` });
    }

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: beta database prompt');
    });

    fireEditorKeyDown(prompt, { key: 'Escape', code: 'Escape' });

    expect(screen.queryByText(/reverse-i-search:/i)).not.toBeInTheDocument();
    expect(
      screen.getByRole('region', { name: /rich composer snapshot/i }),
    ).toHaveTextContent('Draft: working draft');
  });

  it('keeps the current draft on reverse-search misses and closes with Escape', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('alpha prompt');
    fireEditorKeyDown(prompt, { key: 'Enter', code: 'Enter' });
    await user.keyboard('working draft');
    fireEditorKeyDown(prompt, { key: 'r', code: 'KeyR', ctrlKey: true });

    expect(screen.getByText(/reverse-i-search:/i)).toBeInTheDocument();

    for (const key of ['z', 'z', 'z']) {
      fireEditorKeyDown(prompt, { key, code: `Key${key.toUpperCase()}` });
    }

    expect(screen.getByText('zzz')).toBeInTheDocument();
    expect(
      screen.getByRole('region', { name: /rich composer snapshot/i }),
    ).toHaveTextContent('Draft: working draft');

    fireEditorKeyDown(prompt, { key: 'Escape', code: 'Escape' });

    expect(screen.queryByText(/reverse-i-search:/i)).not.toBeInTheDocument();
    expect(
      screen.getByRole('region', { name: /rich composer snapshot/i }),
    ).toHaveTextContent('Draft: working draft');
  });

  it('restores persistable history payloads without inventing file attachments', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();
    const placeholder = `[Pasted Content ${Array.from(LARGE_PASTE).length} chars]`;

    await user.click(prompt);
    await user.keyboard('inspect @fro');
    await user.keyboard('{Tab}');
    await user.click(screen.getByRole('button', { name: /add remote image/i }));
    await user.upload(
      screen.getByLabelText('Attach media files'),
      new File(['local'], 'attached.png', { type: 'image/png' }),
    );
    await user.click(
      screen.getByRole('button', { name: /insert large paste/i }),
    );
    await user.click(screen.getByRole('button', { name: /insert rich link/i }));
    await user.click(screen.getByRole('button', { name: /submit prompt/i }));

    await user.click(prompt);
    await user.keyboard('second draft');
    placeCursorAtStart(prompt);
    fireEditorKeyDown(prompt, { key: 'ArrowUp', code: 'ArrowUp' });

    await waitFor(() => {
      const snapshot = screen.getByRole('region', {
        name: /rich composer snapshot/i,
      });
      expect(snapshot).toHaveTextContent('Draft: inspect @frontend');
      expect(snapshot).not.toHaveTextContent('[Image #2]');
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent(placeholder);
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('openai/composer');
    });
    expect(screen.getByText(REMOTE_IMAGE_URL)).toBeInTheDocument();
    expect(
      screen.queryByRole('list', { name: /attached files/i }),
    ).not.toBeInTheDocument();

    fireEditorKeyDown(prompt, { key: 'Enter', code: 'Enter' });

    const latestSubmission = screen.getByRole('article', {
      name: /submission 1/i,
    });
    expect(latestSubmission).toHaveTextContent('item:@frontend');
    expect(latestSubmission).not.toHaveTextContent('image:attached.png');
    expect(latestSubmission).toHaveTextContent(
      `remote_image:${REMOTE_IMAGE_URL}`,
    );
    expect(latestSubmission).toHaveTextContent(
      'link:openai/composer:https://github.com/openai/composer',
    );
    expect(latestSubmission).toHaveTextContent(
      `Text: inspect @frontend ${placeholder}`,
    );
    expect(latestSubmission).toHaveTextContent(
      'Expanded: inspect @frontend -- batch 1',
    );
  });

  it('recalls a remote-image-only submission from history', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt } = renderRichInput();

    await user.click(screen.getByRole('button', { name: /add remote image/i }));
    await user.click(screen.getByRole('button', { name: /submit prompt/i }));

    await waitFor(() => {
      expect(screen.queryByText(REMOTE_IMAGE_URL)).not.toBeInTheDocument();
    });

    await user.click(prompt);
    fireEditorKeyDown(prompt, { key: 'p', code: 'KeyP', ctrlKey: true });

    await waitFor(() => {
      expect(screen.getByText(REMOTE_IMAGE_URL)).toBeInTheDocument();
    });
  });

  it('does not record a file-only submission that history cannot restore', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt } = renderRichInput();

    await user.upload(
      screen.getByLabelText('Attach media files'),
      new File(['bytes'], 'chart.png', { type: 'image/png' }),
    );
    await user.click(screen.getByRole('button', { name: /submit prompt/i }));

    await user.click(prompt);
    fireEditorKeyDown(prompt, { key: 'p', code: 'KeyP', ctrlKey: true });

    expect(prompt).not.toHaveTextContent('[Image #1]');
    expect(
      screen.getByRole('region', { name: /rich composer snapshot/i }),
    ).toHaveTextContent('History: 0');
    expect(
      screen.queryByRole('list', { name: /attached files/i }),
    ).not.toBeInTheDocument();
  });

  it('keeps repeated prompts with different persistable payloads distinct in history', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('inspect this');
    await user.click(screen.getByRole('button', { name: /add remote image/i }));
    await user.click(screen.getByRole('button', { name: /submit prompt/i }));

    await user.click(prompt);
    await user.keyboard('inspect this');
    fireEditorKeyDown(prompt, { key: 'Enter', code: 'Enter' });

    await user.click(prompt);
    fireEditorKeyDown(prompt, { key: 'p', code: 'KeyP', ctrlKey: true });
    expect(screen.queryByText(REMOTE_IMAGE_URL)).not.toBeInTheDocument();

    fireEditorKeyDown(prompt, { key: 'p', code: 'KeyP', ctrlKey: true });

    await waitFor(() => {
      expect(screen.getByText(REMOTE_IMAGE_URL)).toBeInTheDocument();
    });
  });
});

describe('Composer task running behavior', () => {
  it('queues a plain prompt while a task is running', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput({
      isTaskRunning: true,
    });

    await user.click(prompt);
    await user.keyboard('continue after current task');
    await user.keyboard('{Enter}');

    await waitFor(() => {
      expect(submissions()).toHaveTextContent('Mode: queued');
    });
    expect(submissions()).toHaveTextContent(
      'Text: continue after current task',
    );
  });

  it('keeps a plain prompt editable when Tab is pressed while a task is running', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput({
      isTaskRunning: true,
    });

    await user.click(prompt);
    await user.keyboard('do not queue with tab');
    await user.keyboard('{Tab}');

    expect(submissions()).toHaveTextContent('No submissions');
    expect(
      screen.getByRole('region', { name: /rich composer snapshot/i }),
    ).toHaveTextContent('Draft: do not queue with tab');
  });

  it('queues a leading slash command with args as ParseSlash while a task is running', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput({
      isTaskRunning: true,
    });

    await user.click(prompt);
    await user.keyboard('/review inspect this patch');
    await user.keyboard('{Enter}');

    await waitFor(() => {
      expect(submissions()).toHaveTextContent('Mode: queued');
    });
    expect(submissions()).toHaveTextContent('Action: ParseSlash');
    expect(submissions()).toHaveTextContent('Command: review');
    expect(submissions()).toHaveTextContent('Args: inspect this patch');
  });

  it('queues an unknown leading slash prompt as ParseSlash while a task is running', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput({
      isTaskRunning: true,
    });

    await user.click(prompt);
    await user.keyboard('/unknown inspect this patch');
    await user.keyboard('{Enter}');

    await waitFor(() => {
      expect(submissions()).toHaveTextContent('Mode: queued');
    });
    expect(submissions()).toHaveTextContent('Action: ParseSlash');
    expect(submissions()).toHaveTextContent('Command: none');
    expect(submissions()).toHaveTextContent(
      'Text: /unknown inspect this patch',
    );
    expect(
      screen.queryByText(/unrecognized command: \/unknown/i),
    ).not.toBeInTheDocument();
  });
});

describe('Composer disabled guard', () => {
  it('follows the disabled prop on rerender', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const view = render(
      <Composer.Root {...rootWords} editorAriaLabel="Message">
        <Composer.Editor {...editorWords} />
      </Composer.Root>,
      { wrapper: FakeClock },
    );
    const prompt = await screen.findByRole('textbox', { name: 'Message' });
    expect(prompt).toHaveAttribute('aria-disabled', 'false');
    expect(prompt).toHaveAttribute('contenteditable', 'true');

    view.rerender(
      <Composer.Root {...rootWords} editorAriaLabel="Message" disabled>
        <Composer.Editor {...editorWords} />
      </Composer.Root>,
    );
    await waitFor(() =>
      expect(prompt).toHaveAttribute('aria-disabled', 'true'),
    );
    expect(prompt).toHaveAttribute('contenteditable', 'false');

    view.rerender(
      <Composer.Root {...rootWords} editorAriaLabel="Message">
        <Composer.Editor {...editorWords} />
      </Composer.Root>,
    );
    await waitFor(() =>
      expect(prompt).toHaveAttribute('aria-disabled', 'false'),
    );
    expect(prompt).toHaveAttribute('contenteditable', 'true');
  });

  it('blocks typing, paste, toolbar actions, and keyboard submit while disabled', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput({ disabled: true });

    expect(prompt).toHaveAttribute('aria-disabled', 'true');
    expect(prompt).toHaveAttribute('contenteditable', 'false');

    await user.click(prompt);
    await user.keyboard('blocked text');
    await user.keyboard('{Enter}');
    await user.click(
      screen.getByRole('button', { name: /browse image files/i }),
    );
    await user.click(screen.getByRole('button', { name: /add remote image/i }));
    await user.click(
      screen.getByRole('button', { name: /insert large paste/i }),
    );
    await user.click(screen.getByRole('button', { name: /insert rich link/i }));
    await user.click(screen.getByRole('button', { name: /submit prompt/i }));

    expect(submissions()).toHaveTextContent('No submissions');
    expect(prompt).toHaveTextContent('');
    expect(
      screen.getByRole('region', { name: /rich composer snapshot/i }),
    ).toHaveTextContent('Prepared: empty');
    expect(
      screen.getByRole('button', { name: /browse image files/i }),
    ).toBeDisabled();
    expect(
      screen.getByRole('button', { name: /add remote image/i }),
    ).toBeDisabled();
    expect(
      screen.getByRole('button', { name: /insert large paste/i }),
    ).toBeDisabled();
    expect(
      screen.getByRole('button', { name: /insert rich link/i }),
    ).toBeDisabled();
    expect(
      screen.getByRole('button', { name: /submit prompt/i }),
    ).toBeDisabled();
  });

  it('blocks remote-image-only keyboard and button submit while disabled', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput({
      disabled: true,
      initialRemoteImageUrls: [REMOTE_IMAGE_URL],
    });

    expect(screen.getByText(REMOTE_IMAGE_URL)).toBeInTheDocument();
    await user.click(prompt);
    await user.keyboard('{Enter}');
    await user.keyboard('{Tab}');
    await user.click(screen.getByRole('button', { name: /submit prompt/i }));

    expect(prompt).toHaveAttribute('aria-disabled', 'true');
    expect(submissions()).toHaveTextContent('No submissions');
    expect(screen.getByText(REMOTE_IMAGE_URL)).toBeInTheDocument();
  });
});

describe('Composer prompt length cap', () => {
  it('rejects oversized plain text without clearing the draft', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput({
      maxExpandedTextChars: 12,
    });

    await user.click(prompt);
    await user.keyboard('this draft is too long');
    fireEditorKeyDown(prompt, { key: 'Enter', code: 'Enter' });

    expect(submissions()).toHaveTextContent('No submissions');
    expect(
      screen.getByText(/prompt is too long after expanding pasted content/i),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('region', { name: /rich composer snapshot/i }),
    ).toHaveTextContent('Draft: this draft is too long');
  });

  it('rejects oversized expanded paste content while preserving the atom', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, submissions } = renderRichInput({
      maxExpandedTextChars: 100,
    });
    const placeholder = `[Pasted Content ${Array.from(LARGE_PASTE).length} chars]`;

    await user.click(
      screen.getByRole('button', { name: /insert large paste/i }),
    );
    await user.click(screen.getByRole('button', { name: /submit prompt/i }));

    expect(submissions()).toHaveTextContent('No submissions');
    expect(
      screen.getByText(/prompt is too long after expanding pasted content/i),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('region', { name: /rich composer snapshot/i }),
    ).toHaveTextContent(`Draft: ${placeholder}`);
  });

  it('rejects oversized slash command args after expanding paste content', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput({
      maxExpandedTextChars: 100,
    });
    const placeholder = `[Pasted Content ${Array.from(LARGE_PASTE).length} chars]`;

    await user.click(prompt);
    await user.keyboard('/review ');
    await user.click(
      screen.getByRole('button', { name: /insert large paste/i }),
    );
    await user.click(screen.getByRole('button', { name: /submit prompt/i }));

    expect(submissions()).toHaveTextContent('No submissions');
    expect(
      screen.getByText(/prompt is too long after expanding pasted content/i),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('region', { name: /rich composer snapshot/i }),
    ).toHaveTextContent(`Draft: /review ${placeholder}`);
  });
});

describe('Composer persisted-text restore', () => {
  const SPACED_CANDIDATE: ComposerItemEntry = {
    id: 'skill-revenue',
    trigger: '$',
    value: 'Revenue Analysis',
    label: 'Revenue Analysis',
    detail: 'skill',
    atomic: true,
    persistsAs: '[$Revenue Analysis](skill://revenue)',
    payload: { path: 'skill://revenue', type: 'skill' },
  };

  it('rebinds an item whose value contains spaces', () => {
    const draft = createDraftFromPersistedText({
      text: 'use $Revenue Analysis now',
      slashCommands: [],
      commandTriggers: [],
      mentionCandidates: [SPACED_CANDIDATE],
    });

    expect(draft.mentionBindings).toEqual([
      expect.objectContaining({ trigger: '$', value: 'Revenue Analysis' }),
    ]);
  });

  it('does not rebind a token that only prefixes an item value', () => {
    const draft = createDraftFromPersistedText({
      text: 'use $Revenues now',
      slashCommands: [],
      commandTriggers: [],
      mentionCandidates: [
        { ...SPACED_CANDIDATE, value: 'Revenue', label: 'Revenue' },
      ],
    });

    expect(draft.mentionBindings).toEqual([]);
  });

  it('rebinds items under a trigger the host invented', () => {
    const draft = createDraftFromPersistedText({
      text: 'run ::audit today',
      slashCommands: [],
      commandTriggers: [],
      mentionCandidates: [
        { ...SPACED_CANDIDATE, trigger: '::', value: 'audit', label: 'audit' },
      ],
    });

    expect(draft.mentionBindings).toEqual([
      expect.objectContaining({ trigger: '::', value: 'audit' }),
    ]);
  });
});

describe('Composer link and paste behavior', () => {
  it('restores Markdown-style text links and skill links as structured state', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, submissions } = renderRichInput({
      initialState: stateFromPersistedPrompt(
        'read [docs](composer-text-link://https%3A%2F%2Fexample.test%2Fdocs) with $react-test',
      ),
    });

    await user.click(screen.getByRole('button', { name: /submit prompt/i }));

    expect(submissions()).toHaveTextContent(
      'link:docs:https://example.test/docs',
    );
    expect(submissions()).toHaveTextContent('item:$react-test');
  });

  it('persists a mention as the host-supplied persistsAs text', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, submissions } = renderRichInput({
      initialState: stateFromPersistedPrompt('use $react-test now'),
    });

    await user.click(screen.getByRole('button', { name: /submit prompt/i }));

    expect(submissions()).toHaveTextContent(
      'Text: use [$react-test](skill://react-test) now',
    );
  });

  it('persists a mention without persistsAs as its plain token', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, submissions } = renderRichInput({
      initialState: stateFromPersistedPrompt('ask @frontend now'),
    });

    await user.click(screen.getByRole('button', { name: /submit prompt/i }));

    expect(submissions()).toHaveTextContent('Text: ask @frontend now');
  });

  it('keeps prompt links inside code as literal text', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const persistedPrompt = 'use `$react-test` literally';
    const { user, submissions } = renderRichInput({
      initialState: stateFromPersistedPrompt(persistedPrompt),
    });

    await user.click(screen.getByRole('button', { name: /submit prompt/i }));

    expect(submissions()).toHaveTextContent(`Text: ${persistedPrompt}`);
    expect(submissions()).not.toHaveTextContent('item:$react-test');
  });

  it('keeps a Markdown link inside code as literal text', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const persistedPrompt = 'use `[$react-test](skill://react-test)` literally';
    const { user, submissions } = renderRichInput({
      initialState: stateFromPersistedPrompt(persistedPrompt),
    });

    await user.click(screen.getByRole('button', { name: /submit prompt/i }));

    expect(submissions()).toHaveTextContent(`Text: ${persistedPrompt}`);
    expect(submissions()).not.toHaveTextContent('item:$react-test');
  });

  it('decodes a persisted skill link back into an item', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, submissions } = renderRichInput({
      initialState: stateFromPersistedPrompt(
        'use [$react-test](skill://react-test) now',
      ),
    });

    await user.click(screen.getByRole('button', { name: /submit prompt/i }));

    expect(submissions()).toHaveTextContent('item:$react-test');
    expect(submissions()).toHaveTextContent(
      'Text: use [$react-test](skill://react-test) now',
    );
  });

  it('refreshes restored mention bindings from the current mention catalog', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const text = 'inspect @frontend';
    const label = '@frontend';
    const start = text.indexOf(label);
    const initialState = createComposerState({
      commandTriggers: COMMAND_TRIGGERS,
      text,
      slashCommands: SLASH_COMMANDS,
      mentionCandidates: [],
    });
    const { user, submissions } = renderRichInput({
      initialState: {
        ...initialState,
        elements: [
          {
            id: 'stale-frontend',
            kind: 'mention',
            label,
            range: { start, end: start + label.length },
            detail: 'plugin://old-frontend',
          },
        ],
        mentionBindings: [
          {
            id: 'stale-frontend',
            trigger: '@',
            value: 'frontend',
            payload: { path: 'plugin://old-frontend', type: 'plugin' },
          },
        ],
      },
    });

    await user.click(screen.getByRole('button', { name: /submit prompt/i }));

    expect(submissions()).toHaveTextContent('item:@frontend');
    expect(submissions()).not.toHaveTextContent('plugin://old-frontend');
  });

  it('turns selected text into the label when a URL is pasted over it', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { prompt, submissions } = renderRichInput({
      initialText: 'open docs',
    });
    selectText(prompt, 'docs');

    fireEvent.paste(prompt, {
      clipboardData: clipboardText('https://example.test/docs'),
    });

    await waitFor(() => {
      expect(screen.getByRole('link', { name: 'docs' })).toHaveAttribute(
        'href',
        'https://example.test/docs',
      );
    });

    fireEvent.keyDown(prompt, { key: 'Enter', code: 'Enter' });

    expect(submissions()).toHaveTextContent(
      'link:docs:https://example.test/docs',
    );
    expect(submissions()).toHaveTextContent(
      'Text: open [docs](https://example.test/docs)',
    );
  });

  it('pasting a URL over a selection spanning text and an image atom links the text and prunes the image payload', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const linkLabel = 'docs';
    const imageLabel = '[Image #1]';
    const text = `open ${linkLabel}${imageLabel} tail`;
    const { user, prompt, submissions } = renderRichInput({
      initialText: 'open docstail',
    });

    placeCursorAfterText(prompt, 'docs');
    await user.upload(
      screen.getByLabelText('Attach media files'),
      new File(['bytes'], 'chart.png', { type: 'image/png' }),
    );

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent(`Draft: ${text}`);
    });

    selectTextRange(prompt, linkLabel, imageLabel);
    fireEvent.paste(prompt, {
      clipboardData: clipboardText('https://example.test/docs'),
    });

    await waitFor(() => {
      expect(screen.getByRole('link', { name: 'docs' })).toHaveAttribute(
        'href',
        'https://example.test/docs',
      );
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: open docs tail');
    });

    fireEvent.keyDown(prompt, { key: 'Enter', code: 'Enter' });

    expect(submissions()).toHaveTextContent(
      'link:docs:https://example.test/docs',
    );
    expect(submissions()).toHaveTextContent(
      'Text: open [docs](https://example.test/docs) tail',
    );
    expect(submissions()).not.toHaveTextContent('image:chart.png');
    expect(submissions()).not.toHaveTextContent(`image:${imageLabel}`);
  });

  it('turns collapsed URL paste into a structured text link', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { prompt, submissions } = renderRichInput();

    prompt.focus();
    fireEvent.paste(prompt, {
      clipboardData: clipboardText('https://example.test/docs'),
    });

    await waitFor(() => {
      expect(
        screen.getByRole('link', { name: 'https://example.test/docs' }),
      ).toHaveAttribute('href', 'https://example.test/docs');
    });

    fireEvent.keyDown(prompt, { key: 'Enter', code: 'Enter' });

    expect(submissions()).toHaveTextContent(
      'link:https://example.test/docs:https://example.test/docs',
    );
    expect(submissions()).toHaveTextContent(
      'Text: [https://example.test/docs](https://example.test/docs)',
    );
  });

  it('pastes an image URL as a text link, not a bytes-less image atom', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { prompt, submissions } = renderRichInput();

    prompt.focus();
    fireEvent.paste(prompt, {
      clipboardData: clipboardText('https://example.test/x.png'),
    });

    await waitFor(() => {
      expect(
        screen.getByRole('link', { name: 'https://example.test/x.png' }),
      ).toHaveAttribute('href', 'https://example.test/x.png');
    });
    expect(
      screen.queryByRole('img', { name: '[Image #1]' }),
    ).not.toBeInTheDocument();

    fireEvent.keyDown(prompt, { key: 'Enter', code: 'Enter' });

    expect(submissions()).toHaveTextContent(
      'Text: [https://example.test/x.png](https://example.test/x.png)',
    );
    expect(submissions()).toHaveTextContent(
      'link:https://example.test/x.png:https://example.test/x.png',
    );
    expect(submissions()).not.toHaveTextContent('[Image #1]');
    expect(submissions()).not.toHaveTextContent('image:');
  });

  it('replaces a linked selection with non-URL pasted text and clears stale link metadata', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { prompt, submissions } = renderRichInput({
      initialText: 'open docs',
    });

    selectText(prompt, 'docs');
    fireEvent.paste(prompt, {
      clipboardData: clipboardText('https://example.test/docs'),
    });

    await waitFor(() => {
      expect(screen.getByRole('link', { name: 'docs' })).toHaveAttribute(
        'href',
        'https://example.test/docs',
      );
    });

    selectText(prompt, 'docs');
    fireEvent.paste(prompt, {
      clipboardData: clipboardText('manual'),
    });

    await waitFor(() => {
      expect(screen.queryByRole('link', { name: 'manual' })).toBeNull();
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: open manual');
    });

    fireEvent.keyDown(prompt, { key: 'Enter', code: 'Enter' });

    expect(submissions()).toHaveTextContent('Text: open manual');
    expect(submissions()).not.toHaveTextContent('link:');
  });

  it('keeps duplicate selected-text URL paste links distinct', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { prompt, submissions } = renderRichInput({
      initialText: 'docs and docs',
    });

    selectText(prompt, 'docs');
    fireEvent.paste(prompt, {
      clipboardData: clipboardText('https://example.test/first'),
    });
    selectText(prompt, 'docs', 1);
    fireEvent.paste(prompt, {
      clipboardData: clipboardText('https://example.test/second'),
    });

    await waitFor(() => {
      expect(
        screen
          .getAllByRole('link', { name: 'docs' })
          .map((link) => link.getAttribute('href')),
      ).toEqual(['https://example.test/first', 'https://example.test/second']);
    });

    fireEvent.keyDown(prompt, { key: 'Enter', code: 'Enter' });

    expect(submissions()).toHaveTextContent(
      'link:docs:https://example.test/first',
    );
    expect(submissions()).toHaveTextContent(
      'link:docs:https://example.test/second',
    );
    expect(submissions()).toHaveTextContent(
      'Text: [docs](https://example.test/first) and [docs](https://example.test/second)',
    );
  });

  it('pastes file URI references as structured file mentions', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { prompt, submissions } = renderRichInput();

    fireEvent.paste(prompt, {
      clipboardData: clipboardData({
        'text/uri-list':
          '# copied from file manager\nfile:///Users/ezzabuzaid/project/schema.sql',
      }),
    });

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: @schema.sql');
    });

    fireEvent.keyDown(prompt, { key: 'Enter', code: 'Enter' });

    expect(submissions()).toHaveTextContent('item:@schema.sql');
  });

  it('pastes non-image clipboard files as structured file mentions', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { prompt, submissions } = renderRichInput();
    const file = new File(['select 1'], 'query.sql', { type: 'text/sql' });

    fireEvent.paste(prompt, {
      clipboardData: {
        files: [file],
        getData: () => '',
      },
    });

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: @query.sql');
    });

    fireEvent.keyDown(prompt, { key: 'Enter', code: 'Enter' });

    expect(submissions()).toHaveTextContent('item:@query.sql');
  });

  it('pastes image clipboard files as image attachments', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { prompt, submissions } = renderRichInput();
    const file = new File(['png'], 'clipboard.png', { type: 'image/png' });

    fireEvent.paste(prompt, {
      clipboardData: {
        files: [file],
        getData: () => '',
      },
    });

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: [Image #1]');
    });

    expect(
      await screen.findByRole('img', { name: '[Image #1]' }),
    ).toHaveAttribute('title', 'clipboard.png');

    fireEvent.keyDown(prompt, { key: 'Enter', code: 'Enter' });

    expect(submissions()).toHaveTextContent('image:clipboard.png:3');
    expect(
      screen.queryByRole('list', { name: /attached files/i }),
    ).not.toBeInTheDocument();
  });

  it('treats pasted image paths as file references, not attachments', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { prompt, submissions } = renderRichInput();
    const path = '/Users/ezzabuzaid/project/chart.png';

    fireEvent.paste(prompt, {
      clipboardData: clipboardText(path),
    });

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: @chart.png');
    });

    fireEvent.keyDown(prompt, { key: 'Enter', code: 'Enter' });

    expect(submissions()).toHaveTextContent('item:@chart.png');
    expect(submissions()).not.toHaveTextContent('image:');
  });

  it('drops image files as image attachments', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();
    const file = new File(['png'], 'dropped.png', { type: 'image/png' });

    await user.click(prompt);
    fireEvent.drop(prompt, {
      dataTransfer: {
        files: [file],
        getData: () => '',
      },
    });

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: [Image #1]');
    });

    fireEvent.keyDown(prompt, { key: 'Enter', code: 'Enter' });

    expect(submissions()).toHaveTextContent('image:dropped.png:3');
  });

  it('accepts a file drag over the frame outside the editor', () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { prompt } = renderRichInput();
    const frame = composerFrame(prompt);
    const dataTransfer = {
      types: ['Files'],
      files: [new File(['png'], 'dragged.png', { type: 'image/png' })],
      getData: () => '',
    };

    const dragEnterAllowed = fireEvent.dragEnter(frame, { dataTransfer });
    const dragOverAllowed = fireEvent.dragOver(frame, { dataTransfer });

    expect({ dragEnterAllowed, dragOverAllowed }).toEqual({
      dragEnterAllowed: false,
      dragOverAllowed: false,
    });
  });

  it('leaves a text drag over the frame outside the editor to the browser', () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { prompt } = renderRichInput();
    const frame = composerFrame(prompt);
    const dataTransfer = {
      types: ['text/plain'],
      files: [],
      getData: (type: string) => (type === 'text/plain' ? 'dragged text' : ''),
    };

    const dragEnterAllowed = fireEvent.dragEnter(frame, { dataTransfer });
    const dragOverAllowed = fireEvent.dragOver(frame, { dataTransfer });

    expect({ dragEnterAllowed, dragOverAllowed }).toEqual({
      dragEnterAllowed: true,
      dragOverAllowed: true,
    });
  });

  it('attaches an image file dropped on the frame outside the editor', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();
    const file = new File(['png'], 'dropped.png', { type: 'image/png' });

    await user.click(prompt);
    const dropAllowed = fireEvent.drop(composerFrame(prompt), {
      dataTransfer: {
        types: ['Files'],
        files: [file],
        getData: () => '',
      },
    });

    expect(dropAllowed).toBe(false);
    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: [Image #1]');
    });

    fireEvent.keyDown(prompt, { key: 'Enter', code: 'Enter' });

    expect(submissions()).toHaveTextContent('image:dropped.png:3');
  });

  it('drops file URI references as structured file mentions', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();

    await user.click(prompt);
    fireEvent.drop(prompt, {
      dataTransfer: {
        files: [],
        getData: (type: string) =>
          type === 'text/uri-list'
            ? 'file:///Users/ezzabuzaid/project/report.csv'
            : '',
      },
    });

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: @report.csv');
    });

    fireEvent.keyDown(prompt, { key: 'Enter', code: 'Enter' });

    expect(submissions()).toHaveTextContent('item:@report.csv');
  });

  it('pastes a file URI whose name holds a raw percent sign as a file mention', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const sent: ComposerSubmission[] = [];
    const { prompt } = renderRichInput({
      send: (submission) => {
        sent.push(submission);
      },
    });

    fireEvent.paste(prompt, {
      clipboardData: clipboardData({ 'text/uri-list': 'file:///tmp/100%' }),
    });

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: @100%');
    });

    fireEvent.keyDown(prompt, { key: 'Enter', code: 'Enter' });

    expect(sent.at(0)?.items.find((item) => item.type === 'item')).toEqual(
      expect.objectContaining({
        value: '100%',
        payload: { path: '/tmp/100%', type: 'file' },
      }),
    );
  });

  it('drops a file URI with an encoded hash as a decoded file mention', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const sent: ComposerSubmission[] = [];
    const { user, prompt } = renderRichInput({
      send: (submission) => {
        sent.push(submission);
      },
    });

    await user.click(prompt);
    fireEvent.drop(prompt, {
      dataTransfer: {
        files: [],
        getData: (type: string) =>
          type === 'text/uri-list' ? 'file:///tmp/a%23b' : '',
      },
    });

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: @a#b');
    });

    fireEvent.keyDown(prompt, { key: 'Enter', code: 'Enter' });

    expect(sent.at(0)?.items.find((item) => item.type === 'item')).toEqual(
      expect.objectContaining({
        value: 'a#b',
        payload: { path: '/tmp/a#b', type: 'file' },
      }),
    );
  });

  it('treats image DownloadURL values as links, not attachments', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();

    await user.click(prompt);
    fireEvent.drop(prompt, {
      dataTransfer: {
        files: [],
        getData: (type: string) =>
          type === 'DownloadURL'
            ? 'image/png:chart.png:https://example.test/chart.png'
            : '',
      },
    });

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: https://example.test/chart.png');
    });

    fireEvent.keyDown(prompt, { key: 'Enter', code: 'Enter' });

    expect(submissions()).toHaveTextContent(
      'link:https://example.test/chart.png:https://example.test/chart.png',
    );
    expect(submissions()).not.toHaveTextContent('image:');
  });

  it('drops file DownloadURL values as structured file mentions', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();

    await user.click(prompt);
    fireEvent.drop(prompt, {
      dataTransfer: {
        files: [],
        getData: (type: string) =>
          type === 'DownloadURL'
            ? 'text/csv:report.csv:file:///Users/ezzabuzaid/project/report.csv'
            : '',
      },
    });

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: @report.csv');
    });

    fireEvent.keyDown(prompt, { key: 'Enter', code: 'Enter' });

    expect(submissions()).toHaveTextContent('item:@report.csv');
  });

  it('drops a DownloadURL without a mime:name prefix as the bare URL', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();

    await user.click(prompt);
    fireEvent.drop(prompt, {
      dataTransfer: {
        files: [],
        getData: (type: string) =>
          type === 'DownloadURL' ? 'https://example.test/report' : '',
      },
    });

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: https://example.test/report');
    });

    fireEvent.keyDown(prompt, { key: 'Enter', code: 'Enter' });

    expect(submissions()).toHaveTextContent(
      'link:https://example.test/report:https://example.test/report',
    );
  });

  it('turns browser pastes over the large-paste threshold into paste atoms', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { prompt, submissions } = renderRichInput();
    const pasted = 'A'.repeat(1001);
    const placeholder = '[Pasted Content 1001 chars]';

    fireEvent.paste(prompt, {
      clipboardData: clipboardText(pasted),
    });

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent(`Draft: ${placeholder}`);
    });

    fireEvent.keyDown(prompt, { key: 'Enter', code: 'Enter' });

    expect(submissions()).toHaveTextContent(`Text: ${placeholder}`);
    expect(submissions()).toHaveTextContent(`Expanded: ${pasted}`);
  });

  it('shows a paste atom while submitting expanded pasted content', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, submissions } = renderRichInput();
    const placeholder = `[Pasted Content ${Array.from(LARGE_PASTE).length} chars]`;

    await user.click(
      screen.getByRole('button', { name: /insert large paste/i }),
    );

    expect(
      screen.getByRole('region', { name: /rich composer snapshot/i }),
    ).toHaveTextContent(`Draft: ${placeholder}`);

    await user.click(screen.getByRole('button', { name: /submit prompt/i }));

    expect(submissions()).toHaveTextContent(
      `Text: ${placeholder}Expanded: -- batch 1 CREATE TABLE invoices`,
    );
  });

  it('suffixes duplicate-size paste atoms and expands both on submit', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, submissions } = renderRichInput();
    const placeholder = `[Pasted Content ${Array.from(LARGE_PASTE).length} chars]`;
    const duplicatePlaceholder = `${placeholder} #2`;

    await user.click(
      screen.getByRole('button', { name: /insert large paste/i }),
    );
    await user.click(
      screen.getByRole('button', { name: /insert large paste/i }),
    );

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent(`Draft: ${placeholder}${duplicatePlaceholder}`);
    });

    await user.click(screen.getByRole('button', { name: /submit prompt/i }));

    expect(submissions()).toHaveTextContent(
      `Text: ${placeholder}${duplicatePlaceholder}`,
    );
    expect(submissions()).toHaveTextContent(
      'Expanded: -- batch 1 CREATE TABLE invoices',
    );
    expect(submissions()).toHaveTextContent(
      'GROUP BY status;-- batch 1 CREATE TABLE invoices',
    );
  });

  it('submits explicit rich link atoms as rich link items', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, submissions } = renderRichInput();

    await user.click(screen.getByRole('button', { name: /insert rich link/i }));
    await user.click(screen.getByRole('button', { name: /submit prompt/i }));

    expect(submissions()).toHaveTextContent(
      'rich_link:openai/composer:https://github.com/openai/composer',
    );
    expect(submissions()).toHaveTextContent('OpenAI Composer');
  });
});

describe('Composer atomic token deletion', () => {
  it('deletes an image attachment atom and prunes the image item', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();

    await user.upload(
      screen.getByLabelText('Attach media files'),
      new File(['bytes'], 'chart.png', { type: 'image/png' }),
    );

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: [Image #1]');
    });

    selectText(prompt, '[Image #1]');
    fireEditorKeyDown(prompt, { key: 'Backspace', code: 'Backspace' });

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).not.toHaveTextContent('[Image #1]');
    });

    await user.click(screen.getByRole('button', { name: /submit prompt/i }));

    expect(submissions()).toHaveTextContent('Text: empty');
    expect(submissions()).toHaveTextContent('Expanded: empty');
    expect(submissions()).not.toHaveTextContent('[Image #1]');
  });

  it('backspaces from an image attachment edge and prunes the image item', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput({
      initialText: 'keep ',
    });

    await user.click(prompt);
    placeCursorAfterText(prompt, 'keep ');
    await user.upload(
      screen.getByLabelText('Attach media files'),
      new File(['bytes'], 'chart.png', { type: 'image/png' }),
    );

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: keep [Image #1]');
    });

    placeCursorAfterText(prompt, '[Image #1]');
    fireEditorKeyDown(prompt, { key: 'Backspace', code: 'Backspace' });

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: keep ');
    });

    await user.click(screen.getByRole('button', { name: /submit prompt/i }));

    expect(submissions()).toHaveTextContent('Text: keep');
    expect(submissions()).not.toHaveTextContent('image:chart.png');
  });

  it('deletes a paste atom and prunes expanded pasted content', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();
    const placeholder = `[Pasted Content ${Array.from(LARGE_PASTE).length} chars]`;

    await user.click(
      screen.getByRole('button', { name: /insert large paste/i }),
    );

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent(`Draft: ${placeholder}`);
    });

    selectText(prompt, placeholder);
    fireEditorKeyDown(prompt, { key: 'Delete', code: 'Delete' });

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).not.toHaveTextContent(placeholder);
    });

    await user.click(screen.getByRole('button', { name: /submit prompt/i }));

    expect(submissions()).toHaveTextContent('Text: empty');
    expect(submissions()).toHaveTextContent('Expanded: empty');
    expect(submissions()).not.toHaveTextContent(placeholder);
  });

  it('deletes a paste atom from its leading edge and prunes expanded pasted content', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput({
      initialText: 'keep ',
    });
    const placeholder = `[Pasted Content ${Array.from(LARGE_PASTE).length} chars]`;

    await user.click(prompt);
    placeCursorAfterText(prompt, 'keep ');
    await user.click(
      screen.getByRole('button', { name: /insert large paste/i }),
    );

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent(`Draft: keep ${placeholder}`);
    });

    placeCursorAfterText(prompt, 'keep ');
    fireEditorKeyDown(prompt, { key: 'Delete', code: 'Delete' });

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: keep ');
    });

    await user.click(screen.getByRole('button', { name: /submit prompt/i }));

    expect(submissions()).toHaveTextContent('Text: keep');
    expect(submissions()).not.toHaveTextContent('Expanded: -- batch 1');
  });

  it('backspaces from a paste atom trailing edge and prunes expanded pasted content', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput({
      initialText: 'keep ',
    });
    const placeholder = `[Pasted Content ${Array.from(LARGE_PASTE).length} chars]`;

    await user.click(prompt);
    placeCursorAfterText(prompt, 'keep ');
    await user.click(
      screen.getByRole('button', { name: /insert large paste/i }),
    );

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent(`Draft: keep ${placeholder}`);
    });

    placeCursorAfterText(prompt, placeholder);
    fireEditorKeyDown(prompt, { key: 'Backspace', code: 'Backspace' });

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: keep ');
    });

    await user.click(screen.getByRole('button', { name: /submit prompt/i }));

    expect(submissions()).toHaveTextContent('Text: keep');
    expect(submissions()).not.toHaveTextContent('Expanded: -- batch 1');
  });

  it('deletes a mention atom and prunes the mention binding', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('inspect @fro');
    await user.keyboard('{Tab}');

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: inspect @frontend ');
    });

    selectText(prompt, '@frontend');
    fireEditorKeyDown(prompt, { key: 'Backspace', code: 'Backspace' });

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).not.toHaveTextContent('@frontend');
    });

    await user.click(screen.getByRole('button', { name: /submit prompt/i }));

    expect(submissions()).not.toHaveTextContent('item:@frontend');
    expect(submissions()).toHaveTextContent('Text: inspect');
  });

  it('backspaces from a mention atom edge and prunes the mention binding', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('inspect @fro');
    await user.keyboard('{Tab}');

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: inspect @frontend ');
    });

    placeCursorAfterText(prompt, '@frontend');
    fireEditorKeyDown(prompt, { key: 'Backspace', code: 'Backspace' });

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).not.toHaveTextContent('@frontend');
    });

    await user.click(screen.getByRole('button', { name: /submit prompt/i }));

    expect(submissions()).not.toHaveTextContent('item:@frontend');
    expect(submissions()).toHaveTextContent('Text: inspect');
  });

  it('deletes a rich-link atom and prunes the rich link item', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();

    await user.click(screen.getByRole('button', { name: /insert rich link/i }));

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: openai/composer');
    });

    selectText(prompt, 'openai/composer');
    fireEditorKeyDown(prompt, { key: 'Backspace', code: 'Backspace' });

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).not.toHaveTextContent('openai/composer');
    });

    await user.click(screen.getByRole('button', { name: /submit prompt/i }));

    expect(submissions()).toHaveTextContent('Text: empty');
    expect(submissions()).toHaveTextContent('Expanded: empty');
    expect(submissions()).not.toHaveTextContent('openai/composer');
  });

  it('deletes a selection spanning a text link and image attachment and prunes both structured items', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const text = 'open docs[Image #1] tail';
    const linkLabel = 'docs';
    const imageLabel = '[Image #1]';
    const { user, prompt, submissions } = renderRichInput({
      initialText: 'open docstail',
    });

    selectText(prompt, linkLabel);
    fireEvent.paste(prompt, {
      clipboardData: clipboardText('https://example.test/docs'),
    });
    placeCursorAfterText(prompt, 'docs');
    await user.upload(
      screen.getByLabelText('Attach media files'),
      new File(['bytes'], 'chart.png', { type: 'image/png' }),
    );

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent(`Draft: ${text}`);
    });

    selectTextRange(prompt, linkLabel, imageLabel);
    fireEditorKeyDown(prompt, { key: 'Delete', code: 'Delete' });

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: open tail');
    });

    await user.click(screen.getByRole('button', { name: /submit prompt/i }));

    expect(submissions()).toHaveTextContent('Text: open tail');
    expect(submissions()).not.toHaveTextContent(
      'link:docs:https://example.test/docs',
    );
    expect(submissions()).not.toHaveTextContent('image:chart.png');
    expect(submissions()).not.toHaveTextContent(`image:${imageLabel}`);
    expect(submissions()).not.toHaveTextContent('rich_link:');
  });

  it('deletes a selection spanning image and paste atoms and prunes both payloads', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const imageLabel = '[Image #1]';
    const placeholder = `[Pasted Content ${Array.from(LARGE_PASTE).length} chars]`;
    const { user, prompt, submissions } = renderRichInput({
      initialText: 'keep ',
    });

    placeCursorAfterText(prompt, 'keep ');
    await user.upload(
      screen.getByLabelText('Attach media files'),
      new File(['bytes'], 'chart.png', { type: 'image/png' }),
    );
    await user.click(prompt);
    fireEditorKeyDown(prompt, { key: 'e', code: 'KeyE', ctrlKey: true });
    await user.click(
      screen.getByRole('button', { name: /insert large paste/i }),
    );
    await user.click(prompt);
    fireEditorKeyDown(prompt, { key: 'e', code: 'KeyE', ctrlKey: true });
    await user.keyboard('tail');

    await waitFor(() => {
      const snapshot = screen.getByRole('region', {
        name: /rich composer snapshot/i,
      });
      expect(snapshot).toHaveTextContent(imageLabel);
      expect(snapshot).toHaveTextContent(placeholder);
      expect(snapshot).toHaveTextContent('tail');
    });

    selectTextRange(prompt, imageLabel, placeholder);
    fireEditorKeyDown(prompt, { key: 'Delete', code: 'Delete' });

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: keep tail');
    });

    await user.click(screen.getByRole('button', { name: /submit prompt/i }));

    expect(submissions()).toHaveTextContent('Text: keep tail');
    expect(submissions()).not.toHaveTextContent('image:chart.png');
    expect(submissions()).not.toHaveTextContent('Expanded: -- batch 1');
  });

  it('deletes a cross-line selection spanning mention and paste atoms and prunes both payloads', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const mentionLabel = '@frontend';
    const placeholder = `[Pasted Content ${Array.from(LARGE_PASTE).length} chars]`;
    const text = `keep ${mentionLabel}\n${placeholder} tail`;
    const mentionStart = text.indexOf(mentionLabel);
    const pasteStart = text.indexOf(placeholder);
    const initialState = createComposerState({
      commandTriggers: COMMAND_TRIGGERS,
      text,
      slashCommands: SLASH_COMMANDS,
      mentionCandidates: MENTION_CANDIDATES,
    });

    const { user, prompt, submissions } = renderRichInput({
      initialState: {
        ...initialState,
        elements: [
          {
            id: 'mention-frontend',
            kind: 'mention',
            label: mentionLabel,
            range: {
              start: mentionStart,
              end: mentionStart + mentionLabel.length,
            },
            detail: 'plugin://frontend',
          },
          {
            id: 'paste-1',
            kind: 'paste',
            label: placeholder,
            range: { start: pasteStart, end: pasteStart + placeholder.length },
            detail: `${Array.from(LARGE_PASTE).length} chars`,
          },
        ],
        mentionBindings: [
          {
            id: 'mention-frontend',
            trigger: '@',
            value: 'frontend',
            payload: { path: 'plugin://frontend', type: 'plugin' },
          },
        ],
        pendingPastes: [{ id: 'paste-1', placeholder, content: LARGE_PASTE }],
      },
    });

    await waitFor(() => {
      const snapshot = screen.getByRole('region', {
        name: /rich composer snapshot/i,
      });
      expect(snapshot).toHaveTextContent(`Draft: keep ${mentionLabel}`);
      expect(snapshot).toHaveTextContent(`${placeholder} tail`);
    });

    selectTextRange(prompt, mentionLabel, placeholder);
    fireEditorKeyDown(prompt, { key: 'Delete', code: 'Delete' });

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent(/Draft:\s*keep\s+tail/);
    });

    await user.click(screen.getByRole('button', { name: /submit prompt/i }));

    expect(submissions()).toHaveTextContent('Text: keep tail');
    expect(submissions()).not.toHaveTextContent('item:@frontend');
    expect(submissions()).not.toHaveTextContent('Expanded: -- batch 1');
  });

  it('edits a slash token and prunes slash-command metadata', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();

    await user.click(prompt);
    await user.keyboard('hello /pla');
    await user.keyboard('{Tab}');
    await user.keyboard('now');
    fireEditorKeyDown(prompt, { key: 'Escape', code: 'Escape' });

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: hello /plan now');
    });

    selectText(prompt, '/plan');
    await user.keyboard('/pan');
    fireEditorKeyDown(prompt, { key: 'Escape', code: 'Escape' });

    await waitFor(() => {
      expect(prompt).toHaveTextContent('hello /pan now');
    });

    await user.click(screen.getByRole('button', { name: /submit prompt/i }));

    await waitFor(() => {
      expect(submissions()).toHaveTextContent('Text: hello /pan now');
    });
  });
});

describe('Composer remote image behavior', () => {
  it('submits a remote-image-only prompt with Enter', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();

    await user.click(screen.getByRole('button', { name: /add remote image/i }));
    await user.click(prompt);
    await user.keyboard('{Enter}');

    expect(submissions()).toHaveTextContent(`remote_image:${REMOTE_IMAGE_URL}`);
  });

  it('keeps a remote-image-only prompt editable when Tab is pressed', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();

    await user.click(screen.getByRole('button', { name: /add remote image/i }));
    await user.click(prompt);
    await user.keyboard('{Tab}');

    expect(submissions()).toHaveTextContent('No submissions');
    expect(screen.getByText(REMOTE_IMAGE_URL)).toBeInTheDocument();
  });

  it('selects and removes a remote image from the keyboard', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt } = renderRichInput();

    await user.click(screen.getByRole('button', { name: /add remote image/i }));

    expect(screen.getByText(REMOTE_IMAGE_URL)).toBeInTheDocument();

    await user.click(prompt);
    fireEditorKeyDown(prompt, { key: 'ArrowUp', code: 'ArrowUp' });

    expect(remoteImageRow()).toHaveClass('bg-primary');

    fireEditorKeyDown(prompt, { key: 'Delete', code: 'Delete' });

    await waitFor(() => {
      expect(screen.queryByText(REMOTE_IMAGE_URL)).not.toBeInTheDocument();
    });
  });

  it('clears a selected remote image when editing or clicking inside the editor', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt } = renderRichInput();

    await user.click(screen.getByRole('button', { name: /add remote image/i }));
    await user.click(prompt);
    fireEditorKeyDown(prompt, { key: 'ArrowUp', code: 'ArrowUp' });

    expect(remoteImageRow()).toHaveClass('bg-primary');

    fireEditorKeyDown(prompt, { key: 'x', code: 'KeyX' });

    await waitFor(() => {
      expect(remoteImageRow()).not.toHaveClass('bg-primary');
    });

    placeCursorAtStart(prompt);
    fireEditorKeyDown(prompt, { key: 'ArrowUp', code: 'ArrowUp' });

    expect(remoteImageRow()).toHaveClass('bg-primary');

    await user.click(prompt);

    await waitFor(() => {
      expect(remoteImageRow()).not.toHaveClass('bg-primary');
    });
  });

  it('clears a selected remote image for navigation, escape, and select-all keys', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt } = renderRichInput();

    await user.click(screen.getByRole('button', { name: /add remote image/i }));
    await user.click(prompt);
    fireEditorKeyDown(prompt, { key: 'ArrowUp', code: 'ArrowUp' });

    expect(remoteImageRow()).toHaveClass('bg-primary');

    fireEditorKeyDown(prompt, { key: 'ArrowRight', code: 'ArrowRight' });

    await waitFor(() => {
      expect(remoteImageRow()).not.toHaveClass('bg-primary');
    });

    placeCursorAtStart(prompt);
    fireEditorKeyDown(prompt, { key: 'ArrowUp', code: 'ArrowUp' });

    expect(remoteImageRow()).toHaveClass('bg-primary');

    fireEditorKeyDown(prompt, { key: 'Escape', code: 'Escape' });

    await waitFor(() => {
      expect(remoteImageRow()).not.toHaveClass('bg-primary');
    });

    placeCursorAtStart(prompt);
    fireEditorKeyDown(prompt, { key: 'ArrowUp', code: 'ArrowUp' });

    expect(remoteImageRow()).toHaveClass('bg-primary');

    fireEditorKeyDown(prompt, { key: 'a', code: 'KeyA', ctrlKey: true });

    await waitFor(() => {
      expect(remoteImageRow()).not.toHaveClass('bg-primary');
    });
  });

  it('renumbers image attachments when a remote image is added', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();

    await user.upload(
      screen.getByLabelText('Attach media files'),
      new File(['bytes'], 'chart.png', { type: 'image/png' }),
    );

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: [Image #1]');
    });

    await user.click(screen.getByRole('button', { name: /add remote image/i }));

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: [Image #2]');
    });
    expect(screen.getByText(REMOTE_IMAGE_URL)).toBeInTheDocument();

    fireEvent.keyDown(prompt, { key: 'Enter', code: 'Enter' });

    expect(submissions()).toHaveTextContent('image:chart.png:5');
    expect(submissions()).toHaveTextContent(`remote_image:${REMOTE_IMAGE_URL}`);
  });
});

describe('Composer attachments', () => {
  it('owns preview URLs, image fallback, and disabled removal through the composer', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const createObjectUrl = vi.spyOn(URL, 'createObjectURL');
    const revokeObjectUrl = vi.spyOn(URL, 'revokeObjectURL');
    const user = userEvent.setup();
    const view = render(<RichInputScenario persistDraft={false} />, {
      wrapper: FakeClock,
    });

    try {
      const files = [
        new File(['still'], 'still.png', { type: 'image/png' }),
        new File(['clip'], 'clip.mp4', { type: 'video/mp4' }),
        new File(['track'], 'track.mp3', { type: 'audio/mpeg' }),
      ];
      await user.upload(screen.getByLabelText('Attach media files'), files);

      const image = await screen.findByRole<HTMLImageElement>('img', {
        name: '[Image #1]',
      });
      const imageUrl = image.src;
      const videoTile = screen.getByRole('img', { name: '[Video #2]' });
      const video = videoTile.querySelector('video');
      if (!video) {
        throw new Error('Missing video preview');
      }
      const videoUrl = video.src;
      expect(createObjectUrl).toHaveBeenCalledTimes(2);
      expect(createObjectUrl).toHaveBeenNthCalledWith(1, files[0]);
      expect(createObjectUrl).toHaveBeenNthCalledWith(2, files[1]);

      fireEvent.error(image);
      expect(screen.getByRole('img', { name: '[Image #1]' })).toHaveTextContent(
        'still.png',
      );
      Object.defineProperty(video, 'duration', { value: 65.2 });
      fireEvent.loadedMetadata(video);
      expect(videoTile).toHaveTextContent('1:05');

      view.rerender(<RichInputScenario persistDraft={false} disabled />);
      const removeImage = screen.getByRole('button', {
        name: 'Remove [Image #1]',
      });
      expect(removeImage).toBeDisabled();
      await user.click(removeImage);
      expect(screen.getAllByRole('listitem')).toHaveLength(3);

      view.rerender(<RichInputScenario persistDraft={false} />);
      await user.click(removeImage);
      expect(revokeObjectUrl).toHaveBeenCalledWith(imageUrl);
      expect(revokeObjectUrl).not.toHaveBeenCalledWith(videoUrl);
      expect(screen.getByRole('img', { name: '[Video #1]' })).toHaveTextContent(
        '1:05',
      );
      expect(createObjectUrl).toHaveBeenCalledTimes(2);

      view.unmount();
      expect(revokeObjectUrl).toHaveBeenCalledWith(videoUrl);
      expect(revokeObjectUrl).toHaveBeenCalledTimes(2);
    } finally {
      view.unmount();
      createObjectUrl.mockRestore();
      revokeObjectUrl.mockRestore();
    }
  });

  it('attaches images chosen from the file input and submits their bytes', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();
    const input = screen.getByLabelText<HTMLInputElement>('Attach media files');
    const openFileDialog = vi.spyOn(input, 'click');

    try {
      await user.click(
        screen.getByRole('button', { name: /browse image files/i }),
      );
      expect(openFileDialog).toHaveBeenCalledOnce();
    } finally {
      openFileDialog.mockRestore();
    }

    await user.upload(input, [
      new File(['first'], 'first.png', { type: 'image/png' }),
      new File(['second!'], 'second.jpg', { type: 'image/jpeg' }),
    ]);

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: [Image #1] [Image #2]');
    });
    const strip = await screen.findByRole('list', { name: /attached files/i });
    expect(
      await within(strip).findByRole('img', { name: '[Image #1]' }),
    ).toHaveAttribute('title', 'first.png');
    expect(
      within(strip).getByRole('img', { name: '[Image #2]' }),
    ).toHaveAttribute('title', 'second.jpg');
    expect(input.value).toBe('');

    fireEvent.keyDown(prompt, { key: 'Enter', code: 'Enter' });

    expect(submissions()).toHaveTextContent('image:first.png:5');
    expect(submissions()).toHaveTextContent('image:second.jpg:7');
    expect(
      screen.queryByRole('list', { name: /attached files/i }),
    ).not.toBeInTheDocument();
  });

  it('hands the submission its image, video and audio files in placeholder order, and no file for a mention', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const sent: ComposerSubmission[] = [];
    const { user, prompt } = renderRichInput({
      send: (submission) => {
        sent.push(submission);
      },
    });

    const uploaded = [
      new File(['first'], 'first.png', { type: 'image/png' }),
      new File(['clip'], 'clip.mp4', { type: 'video/mp4' }),
      new File(['second'], 'second.png', { type: 'image/png' }),
    ];

    await user.upload(screen.getByLabelText('Attach media files'), uploaded);
    fireEvent.paste(prompt, {
      clipboardData: clipboardData({ 'text/uri-list': 'file:///tmp/notes.md' }),
    });
    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('[Image #1] [Video #2] [Image #3]');
    });
    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('@notes.md');
    });

    fireEvent.keyDown(prompt, { key: 'Enter', code: 'Enter' });

    expect({
      files: sent.at(0)?.files.map((file) => file.name),
      sameFiles: sent
        .at(0)
        ?.files.every((file, index) => file === uploaded[index]),
      mention: sent.at(0)?.items.some((item) => item.type === 'item'),
    }).toEqual({
      files: ['first.png', 'clip.mp4', 'second.png'],
      sameFiles: true,
      mention: true,
    });
  });

  it("gives the persistedPrompt of an image and words only the user's words, with no space where the image marker was (#6316)", async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const sent: ComposerSubmission[] = [];
    const { user, prompt } = renderRichInput({
      send: (submission) => {
        sent.push(submission);
      },
    });

    await user.upload(
      screen.getByLabelText('Attach media files'),
      new File(['lab'], 'lab.png', { type: 'image/png' }),
    );
    await user.click(prompt);
    await user.keyboard('What is the potassium value?');
    fireEvent.keyDown(prompt, { key: 'Enter', code: 'Enter' });

    expect({
      prompt: sent.at(0)?.prompt,
      persistedPrompt: sent.at(0)?.persistedPrompt,
    }).toEqual({
      prompt: '[Image #1] What is the potassium value?',
      persistedPrompt: 'What is the potassium value?',
    });
  });

  it('keeps a skill mention after the image marker whole in the persistedPrompt (#6316)', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const sent: ComposerSubmission[] = [];
    const { user, prompt } = renderRichInput({
      send: (submission) => {
        sent.push(submission);
      },
    });

    await user.upload(
      screen.getByLabelText('Attach media files'),
      new File(['lab'], 'lab.png', { type: 'image/png' }),
    );
    await user.click(prompt);
    await user.keyboard('use $react');
    await user.keyboard('{Tab}');
    await user.keyboard('now');
    fireEvent.keyDown(prompt, { key: 'Enter', code: 'Enter' });

    expect(sent.at(0)?.persistedPrompt).toBe(
      'use [$react-test](skill://react-test) now',
    );
  });

  it('rejects a non-media file from the file input with an inline error', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    renderRichInput();
    const user = userEvent.setup({ applyAccept: false });

    await user.upload(
      screen.getByLabelText('Attach media files'),
      new File(['a,b'], 'report.csv', { type: 'text/csv' }),
    );

    expect(
      await screen.findByText(
        'Only image, video, or audio files can be attached: report.csv',
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('region', { name: /rich composer snapshot/i }),
    ).not.toHaveTextContent('[Image #1]');
    expect(
      screen.queryByRole('list', { name: /attached files/i }),
    ).not.toBeInTheDocument();
  });

  it('attaches video and audio files under their own placeholders and renumbers across kinds', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();

    await user.upload(screen.getByLabelText('Attach media files'), [
      new File(['still'], 'still.png', { type: 'image/png' }),
      new File(['clip bytes'], 'clip.mov', { type: 'video/quicktime' }),
      new File(['track'], 'track.mp3', { type: 'audio/mpeg' }),
    ]);

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: [Image #1] [Video #2] [Audio #3]');
    });
    const strip = await screen.findByRole('list', { name: /attached files/i });
    expect(
      await within(strip).findByRole('img', { name: '[Video #2]' }),
    ).toHaveAttribute('title', 'clip.mov');
    expect(
      within(strip).getByRole('img', { name: '[Audio #3]' }),
    ).toHaveTextContent('track.mp3');

    await user.click(screen.getByRole('button', { name: 'Remove [Image #1]' }));

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: [Video #1] [Audio #2]');
    });
    expect(
      await screen.findByRole('img', { name: '[Video #1]' }),
    ).toHaveAttribute('title', 'clip.mov');
    expect(
      screen.queryByRole('button', { name: 'Remove [Audio #3]' }),
    ).not.toBeInTheDocument();

    fireEvent.keyDown(prompt, { key: 'Enter', code: 'Enter' });

    expect(submissions()).toHaveTextContent('video:clip.mov:10');
    expect(submissions()).toHaveTextContent('audio:track.mp3:5');
    expect(submissions()).not.toHaveTextContent('still.png');
  });

  it('removes an attached image from the thumbnail strip and renumbers the rest', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { user, prompt, submissions } = renderRichInput();

    await user.upload(screen.getByLabelText('Attach media files'), [
      new File(['first'], 'first.png', { type: 'image/png' }),
      new File(['second!'], 'second.png', { type: 'image/png' }),
    ]);
    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: [Image #1] [Image #2]');
    });

    await user.click(screen.getByRole('button', { name: 'Remove [Image #1]' }));

    await waitFor(() => {
      const snapshot = screen.getByRole('region', {
        name: /rich composer snapshot/i,
      });
      expect(snapshot).toHaveTextContent('Draft: [Image #1]');
      expect(snapshot).not.toHaveTextContent('[Image #2]');
    });
    expect(
      await screen.findByRole('img', { name: '[Image #1]' }),
    ).toHaveAttribute('title', 'second.png');
    expect(
      screen.queryByRole('button', { name: 'Remove [Image #2]' }),
    ).not.toBeInTheDocument();

    fireEvent.keyDown(prompt, { key: 'Enter', code: 'Enter' });

    expect(submissions()).toHaveTextContent('image:second.png:7');
    expect(submissions()).not.toHaveTextContent('first.png');
  });

  it('restores attached image bytes when the send is rejected', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { promise, reject } = Promise.withResolvers<never>();
    let sends = 0;
    const { user, prompt, submissions } = renderRichInput({
      persistDraft: false,
      send: () => {
        sends += 1;
        return sends === 1 ? promise : Promise.resolve();
      },
    });

    await user.upload(
      screen.getByLabelText('Attach media files'),
      new File(['bytes'], 'retry.png', { type: 'image/png' }),
    );
    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: [Image #1]');
    });

    fireEvent.keyDown(prompt, { key: 'Enter', code: 'Enter' });

    expect(submissions()).toHaveTextContent('image:retry.png:5');
    expect(
      screen.getByRole('region', { name: /rich composer snapshot/i }),
    ).not.toHaveTextContent('[Image #1]');
    expect(
      screen.queryByRole('list', { name: /attached files/i }),
    ).not.toBeInTheDocument();

    await act(async () => reject(new Error('offline')));

    expect(await screen.findByText('offline')).toBeInTheDocument();
    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: [Image #1]');
    });
    expect(
      await screen.findByRole('img', { name: '[Image #1]' }),
    ).toHaveAttribute('title', 'retry.png');

    fireEvent.keyDown(prompt, { key: 'Enter', code: 'Enter' });

    await waitFor(() => {
      expect(screen.getAllByText('image:retry.png:5')).toHaveLength(2);
    });
  });

  it('gives an aborted send back to the composer, text and image, with no error', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { promise, reject } = Promise.withResolvers<never>();
    const { user, prompt } = renderRichInput({
      persistDraft: false,
      send: () => promise,
    });

    await user.upload(
      screen.getByLabelText('Attach media files'),
      new File(['bytes'], 'aborted.png', { type: 'image/png' }),
    );
    await user.click(prompt);
    await user.keyboard(' what is this?');
    fireEvent.keyDown(prompt, { key: 'Enter', code: 'Enter' });
    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).not.toHaveTextContent('[Image #1]');
    });

    await act(async () =>
      reject(new DOMException('The operation was aborted.', 'AbortError')),
    );

    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Draft: [Image #1] what is this?');
    });
    expect({
      paragraphs: prompt.querySelectorAll('p').length,
      image: screen.getByRole('img', { name: '[Image #1]' }).title,
      alert: screen.queryByRole('alert'),
    }).toEqual({ paragraphs: 1, image: 'aborted.png', alert: null });
  });

  it('does not bring a failed send back into a composer typed in since: the error shows and the typed draft stays (#6470)', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { promise, reject } = Promise.withResolvers<never>();
    const { user, prompt } = renderRichInput({
      persistDraft: false,
      send: () => promise,
    });

    await user.click(prompt);
    await user.keyboard('first question');
    fireEvent.keyDown(prompt, { key: 'Enter', code: 'Enter' });
    await user.keyboard('typed meanwhile');

    await act(async () => reject(new Error('offline')));

    expect(await screen.findByText('offline')).toBeInTheDocument();
    expect(
      Array.from(prompt.querySelectorAll('p'), (p) => p.textContent),
    ).toEqual(['typed meanwhile']);
  });

  it('brings back only the latest send: an earlier send that rejects after a later one leaves the composer empty (#6470)', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const first = Promise.withResolvers<never>();
    const second = Promise.withResolvers<void>();
    const sends = [first.promise, second.promise];
    const { user, prompt } = renderRichInput({
      persistDraft: false,
      send: () => sends.shift(),
    });

    await user.click(prompt);
    await user.keyboard('first?');
    fireEvent.keyDown(prompt, { key: 'Enter', code: 'Enter' });
    await user.keyboard('second?');
    fireEvent.keyDown(prompt, { key: 'Enter', code: 'Enter' });

    await act(async () => second.resolve());
    await act(async () => first.reject(new Error('offline')));

    expect(await screen.findByText('offline')).toBeInTheDocument();
    expect(
      Array.from(prompt.querySelectorAll('p'), (p) => p.textContent),
    ).toEqual(['']);
  });

  it('gives a rejected send its remote image back (#6470)', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { promise, reject } = Promise.withResolvers<never>();
    const { user, prompt } = renderRichInput({
      persistDraft: false,
      send: () => promise,
    });

    await user.click(screen.getByRole('button', { name: /add remote image/i }));
    await user.click(prompt);
    await user.keyboard('what is this chart?');
    const sent = Array.from(prompt.querySelectorAll('p'), (p) => p.textContent);
    fireEvent.keyDown(prompt, { key: 'Enter', code: 'Enter' });
    await waitFor(() => {
      expect(screen.queryByText(REMOTE_IMAGE_URL)).not.toBeInTheDocument();
    });

    await act(async () => reject(new Error('offline')));

    expect(await screen.findByText('offline')).toBeInTheDocument();
    expect({
      remoteImage: screen.queryByText(REMOTE_IMAGE_URL) !== null,
      paragraphs: Array.from(
        prompt.querySelectorAll('p'),
        (p) => p.textContent,
      ),
    }).toEqual({ remoteImage: true, paragraphs: sent });
    expect(sent).toContain('what is this chart?');
  });

  it('counts a remote image attached since the send as touched: the failed send does not come back (#6470)', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { promise, reject } = Promise.withResolvers<never>();
    const { user, prompt } = renderRichInput({
      persistDraft: false,
      send: () => promise,
    });

    await user.click(prompt);
    await user.keyboard('first question');
    fireEvent.keyDown(prompt, { key: 'Enter', code: 'Enter' });
    await user.click(screen.getByRole('button', { name: /add remote image/i }));

    await act(async () => reject(new Error('offline')));

    expect(await screen.findByText('offline')).toBeInTheDocument();
    expect({
      remoteImages: screen.queryAllByText(REMOTE_IMAGE_URL).length,
      paragraphs: Array.from(
        prompt.querySelectorAll('p'),
        (p) => p.textContent,
      ),
    }).toEqual({ remoteImages: 1, paragraphs: [''] });
  });
});

function selectText(root: HTMLElement, text: string, occurrence = 0) {
  const match = findTextOccurrence(root, text, occurrence);
  if (!match) {
    throw new Error(`Could not find text node containing ${text}`);
  }
  root.focus();
  const range = document.createRange();
  range.setStart(match.node, match.start);
  range.setEnd(match.node, match.start + text.length);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

function selectTextRange(
  root: HTMLElement,
  startText: string,
  endText: string,
) {
  const start = findTextOccurrence(root, startText, 0);
  const end = findTextOccurrence(root, endText, 0);
  if (!start) {
    throw new Error(`Could not find selection start ${startText}`);
  }
  if (!end) {
    throw new Error(`Could not find selection end ${endText}`);
  }
  root.focus();
  const range = document.createRange();
  range.setStart(start.node, start.start);
  range.setEnd(end.node, end.start + endText.length);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

function placeCursorAfterText(root: HTMLElement, text: string) {
  const textNode = findTextNode(root, text);
  if (!textNode) {
    throw new Error(`Could not find text node containing ${text}`);
  }
  const start = textNode.textContent?.indexOf(text) ?? -1;
  if (start === -1) {
    throw new Error(`Could not place cursor after missing text ${text}`);
  }
  root.focus();
  const range = document.createRange();
  range.setStart(textNode, start + text.length);
  range.collapse(true);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

function placeCursorBeforeText(root: HTMLElement, text: string) {
  const textNode = findTextNode(root, text);
  if (!textNode) {
    throw new Error(`Could not find text node containing ${text}`);
  }
  const start = textNode.textContent?.indexOf(text) ?? -1;
  if (start === -1) {
    throw new Error(`Could not place cursor before missing text ${text}`);
  }
  root.focus();
  const range = document.createRange();
  range.setStart(textNode, start);
  range.collapse(true);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

function placeCursorAtStart(root: HTMLElement) {
  root.focus();
  const range = document.createRange();
  range.selectNodeContents(root);
  range.collapse(true);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

function fireEditorKeyDown(
  root: HTMLElement,
  event: Parameters<typeof fireEvent.keyDown>[1],
) {
  act(() => {
    fireEvent.keyDown(root, event);
  });
}

async function fireEditorKeyDownSettled(
  root: HTMLElement,
  event: Parameters<typeof fireEvent.keyDown>[1],
) {
  await act(async () => {
    fireEvent.keyDown(root, event);
  });
}

function remoteImageRow() {
  const row = screen.getByText('[Image #1]').closest('div');
  if (!row) {
    throw new Error('Expected the remote image row to be rendered');
  }
  return row;
}

function composerFrame(prompt: HTMLElement) {
  const frame = prompt.closest<HTMLElement>('[data-slot="composer-frame"]');
  if (!frame) {
    throw new Error('Expected the prompt to sit inside the composer frame');
  }
  return frame;
}

function findTextNode(root: Node, text: string): Text | null {
  if (root instanceof Text && root.textContent?.includes(text)) {
    return root;
  }
  for (const child of Array.from(root.childNodes)) {
    const found = findTextNode(child, text);
    if (found) {
      return found;
    }
  }
  return null;
}

function findTextOccurrence(
  root: Node,
  text: string,
  occurrence: number,
): { node: Text; start: number } | null {
  if (root instanceof Text) {
    const content = root.textContent ?? '';
    let fromIndex = 0;
    while (fromIndex <= content.length) {
      const start = content.indexOf(text, fromIndex);
      if (start === -1) {
        break;
      }
      if (occurrence === 0) {
        return { node: root, start };
      }
      occurrence -= 1;
      fromIndex = start + text.length;
    }
  }
  for (const child of Array.from(root.childNodes)) {
    const found = findTextOccurrence(child, text, occurrence);
    if (found) {
      return found;
    }
    occurrence -= countTextOccurrences(child, text);
  }
  return null;
}

function countTextOccurrences(root: Node, text: string): number {
  if (root.nodeType === Node.TEXT_NODE) {
    const content = root.textContent ?? '';
    let count = 0;
    let fromIndex = 0;
    while (fromIndex <= content.length) {
      const start = content.indexOf(text, fromIndex);
      if (start === -1) {
        break;
      }
      count += 1;
      fromIndex = start + text.length;
    }
    return count;
  }
  return Array.from(root.childNodes).reduce(
    (count, child) => count + countTextOccurrences(child, text),
    0,
  );
}

function clipboardText(text: string) {
  return clipboardData({
    'text/plain': text,
    text,
  });
}

function clipboardData(data: Record<string, string>) {
  return {
    files: [],
    getData: (type: string) => data[type] ?? '',
  };
}

function StateChangeCountScenario() {
  const [parentRenders, setParentRenders] = useState(0);
  const [stateChanges, setStateChanges] = useState(0);
  const [draftKey] = useState(() =>
    seedDraft(
      createComposerState({
        commandTriggers: COMMAND_TRIGGERS,
        text: 'a draft that produces a prepared payload',
        slashCommands: SLASH_COMMANDS,
        mentionCandidates: MENTION_CANDIDATES,
      }),
    ),
  );

  return (
    <>
      <Composer.Root
        {...rootWords}
        draftKey={draftKey}
        onStateChange={() => setStateChanges((current) => current + 1)}
      >
        {registryTriggers()}
        <Composer.Content>
          <Composer.Editor {...editorWords} />
        </Composer.Content>
      </Composer.Root>
      <button
        type="button"
        onClick={() => setParentRenders((current) => current + 1)}
      >
        Force parent render
      </button>
      <section aria-label="composer notifications">
        <p>Parent renders: {parentRenders}</p>
        <p>State changes: {stateChanges}</p>
      </section>
    </>
  );
}

describe('Composer registry-dependent restore', () => {
  it('rebuilds the slash-command mark and command payload for a known command', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { prompt } = renderRichInput({
      initialText: '/review Please inspect this patch',
    });

    const mark = prompt.querySelector('[data-token="slash-command"]');
    expect(mark).not.toBeNull();
    expect(mark).toHaveTextContent('/review');
    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Prepared: command-with-args:');
    });
  });

  it('rebuilds mention atoms with their bindings when restoring a draft', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { prompt } = renderRichInput({
      initialText: 'Ask @frontend and $react-test about this',
    });

    const plugin = prompt.querySelector('[data-composer-mention="frontend"]');
    expect(plugin).not.toBeNull();
    expect(plugin).toHaveTextContent('@frontend');
    expect(plugin).toHaveAttribute('data-composer-mention-trigger', '@');

    const skill = prompt.querySelector('[data-composer-mention-trigger="$"]');
    expect(skill).not.toBeNull();
    expect(skill).toHaveTextContent('$react-test');
  });

  it('leaves an unknown slash command as plain text with no command payload', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { prompt } = renderRichInput({
      initialText: '/unregistered do the thing',
    });

    expect(prompt.querySelector('[data-token="slash-command"]')).toBeNull();
    expect(prompt).toHaveTextContent('/unregistered do the thing');
    await waitFor(() => {
      expect(
        screen.getByRole('region', { name: /rich composer snapshot/i }),
      ).toHaveTextContent('Prepared: submitted:');
    });
  });

  it('notifies state changes only for real state changes, not parent re-renders', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const user = userEvent.setup();
    render(<StateChangeCountScenario />, { wrapper: FakeClock });
    const notifications = () =>
      screen.getByRole('region', { name: /composer notifications/i });
    const changeCount = () =>
      Number(
        notifications().textContent?.match(/State changes: (\d+)/)?.[1] ?? '0',
      );

    await waitFor(() => {
      expect(changeCount()).toBeGreaterThan(0);
    });
    const mounted = changeCount();

    await user.click(
      screen.getByRole('button', { name: /force parent render/i }),
    );

    expect(notifications()).toHaveTextContent('Parent renders: 1');
    expect(changeCount()).toBe(mounted);

    await user.click(
      screen.getByRole('textbox', { name: /rich prompt composer/i }),
    );
    await user.keyboard('hello');

    await waitFor(() => {
      expect(changeCount()).toBeGreaterThan(mounted);
    });
  });
});

describe('Composer host-declared triggers', () => {
  it('drives suggestions from a non-default command trigger', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const user = userEvent.setup();
    const submitted: ComposerSubmission[] = [];
    render(
      <Composer.Root
        {...rootWords}
        onSubmit={(submission) => {
          submitted.push(submission);
        }}
      >
        <Composer.Trigger trigger="#">
          <Composer.Command
            id="cmd-deploy"
            value="deploy"
            label="Deploy"
            detail="Ship the build"
          />
        </Composer.Trigger>
        <Composer.Content>
          <Composer.Popup {...popupWords} />
          <Composer.Editor {...editorWords} />
        </Composer.Content>
      </Composer.Root>,
      { wrapper: FakeClock },
    );
    const prompt = screen.getByRole('textbox', {
      name: /rich prompt composer/i,
    });

    await user.click(prompt);
    await user.keyboard('#dep');

    const listbox = await screen.findByRole('listbox');
    expect(within(listbox).getByText('#deploy')).toBeInTheDocument();

    await user.keyboard('{Tab}');
    expect(prompt).toHaveTextContent('#deploy');
  });

  it('ignores the former default trigger when the host does not declare it', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const user = userEvent.setup();
    render(
      <Composer.Root {...rootWords}>
        <Composer.Trigger trigger="#">
          <Composer.Command
            id="cmd-deploy"
            value="deploy"
            label="Deploy"
            detail="Ship the build"
          />
        </Composer.Trigger>
        <Composer.Content>
          <Composer.Popup {...popupWords} />
          <Composer.Editor {...editorWords} />
        </Composer.Content>
      </Composer.Root>,
      { wrapper: FakeClock },
    );
    const prompt = screen.getByRole('textbox', {
      name: /rich prompt composer/i,
    });

    await user.click(prompt);
    await user.keyboard('/dep');

    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    expect(prompt).toHaveTextContent('/dep');
  });

  it('lists only the items belonging to the active trigger', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const user = userEvent.setup();
    render(
      <Composer.Root {...rootWords}>
        {registryTriggers()}
        <Composer.Content>
          <Composer.Popup {...popupWords} />
          <Composer.Editor {...editorWords} />
        </Composer.Content>
      </Composer.Root>,
      { wrapper: FakeClock },
    );
    const prompt = screen.getByRole('textbox', {
      name: /rich prompt composer/i,
    });

    await user.click(prompt);
    await user.keyboard('/');
    const commandList = await screen.findByRole('listbox');
    expect(within(commandList).getByText('/review')).toBeInTheDocument();
    expect(
      within(commandList).queryByText('@frontend'),
    ).not.toBeInTheDocument();
    expect(
      within(commandList).queryByText('$react-test'),
    ).not.toBeInTheDocument();

    await user.keyboard('{Escape}');
    await user.keyboard(' @');
    const mentionList = await screen.findByRole('listbox');
    expect(within(mentionList).getByText('@frontend')).toBeInTheDocument();
    expect(within(mentionList).queryByText('/review')).not.toBeInTheDocument();
    expect(
      within(mentionList).queryByText('$react-test'),
    ).not.toBeInTheDocument();
  });

  it('takes a mention sigil from its enclosing trigger', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const user = userEvent.setup();
    render(
      <Composer.Root {...rootWords}>
        <Composer.Trigger trigger="~">
          <Composer.Mention
            value="audit"
            payload={{ path: 'skill://audit', type: 'skill' }}
            id="skill-audit"
            label="audit"
            detail="skill"
          />
        </Composer.Trigger>
        <Composer.Content>
          <Composer.Popup {...popupWords} />
          <Composer.Editor {...editorWords} />
        </Composer.Content>
      </Composer.Root>,
      { wrapper: FakeClock },
    );
    const prompt = screen.getByRole('textbox', {
      name: /rich prompt composer/i,
    });

    await user.click(prompt);
    await user.keyboard('~aud');
    const listbox = await screen.findByRole('listbox');
    expect(within(listbox).getByText('~audit')).toBeInTheDocument();

    await user.keyboard('{Tab}');
    expect(prompt).toHaveTextContent('~audit');
  });

  it('matches mentions under a multi-character trigger', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const user = userEvent.setup();
    render(
      <Composer.Root {...rootWords}>
        <Composer.Trigger trigger="::">
          <Composer.Mention
            value="audit"
            payload={{ path: 'skill://audit', type: 'skill' }}
            id="skill-audit"
            label="audit"
            detail="skill"
          />
        </Composer.Trigger>
        <Composer.Content>
          <Composer.Popup {...popupWords} />
          <Composer.Editor {...editorWords} />
        </Composer.Content>
      </Composer.Root>,
      { wrapper: FakeClock },
    );
    const prompt = screen.getByRole('textbox', {
      name: /rich prompt composer/i,
    });

    await user.click(prompt);
    await user.keyboard('::aud');
    const listbox = await screen.findByRole('listbox');
    expect(within(listbox).getByText('::audit')).toBeInTheDocument();

    await user.keyboard('{Tab}');
    expect(prompt).toHaveTextContent('::audit');
  });

  it('leaves the command menu inert when no command trigger is declared', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const user = userEvent.setup();
    function MenuScenario() {
      return (
        <Composer.Root {...rootWords}>
          <Composer.Trigger trigger="@">
            <Composer.Mention
              value="frontend"
              payload={{ path: 'plugin://frontend', type: 'plugin' }}
              id="plugin-frontend"
              label="frontend"
              detail="plugin"
            />
          </Composer.Trigger>
          <Composer.Content>
            <Composer.Popup {...popupWords} />
            <Composer.Editor {...editorWords} />
          </Composer.Content>
          <MenuToggle />
        </Composer.Root>
      );
    }
    function MenuToggle() {
      const { actions } = useComposer('MenuToggle');
      return (
        <button type="button" onClick={() => actions.toggleSlashMenu()}>
          Toggle menu
        </button>
      );
    }
    render(<MenuScenario />, { wrapper: FakeClock });

    await user.click(screen.getByRole('button', { name: /toggle menu/i }));

    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
  });

  it('rejects items placed outside a trigger', () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    expect(() =>
      render(
        <Composer.Root {...rootWords}>
          <Composer.Command
            id="cmd-deploy"
            value="deploy"
            label="Deploy"
            detail="Ship the build"
          />
          <Composer.Content>
            <Composer.Editor {...editorWords} />
          </Composer.Content>
        </Composer.Root>,
        { wrapper: FakeClock },
      ),
    ).toThrow(/must be placed inside a <Composer.Trigger>/);
  });

  it('rejects items hidden behind a wrapper component', () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    function SkillItem() {
      return (
        <Composer.Mention
          id="skill-audit"
          value="audit"
          label="audit"
          detail="skill"
        />
      );
    }

    expect(() =>
      render(
        <Composer.Root {...rootWords}>
          <Composer.Trigger trigger="$">
            <SkillItem />
          </Composer.Trigger>
          <Composer.Content>
            <Composer.Editor {...editorWords} />
          </Composer.Content>
        </Composer.Root>,
        { wrapper: FakeClock },
      ),
    ).toThrow(/accepts only <Composer.Command> and <Composer.Mention>/);
  });

  it('rejects a trigger that mixes commands and mentions', () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    expect(() =>
      render(
        <Composer.Root {...rootWords}>
          <Composer.Trigger trigger="/">
            <Composer.Command
              id="cmd-deploy"
              value="deploy"
              label="Deploy"
              detail="Ship the build"
            />
            <Composer.Mention
              value="frontend"
              payload={{ path: 'plugin://frontend', type: 'plugin' }}
              id="plugin-frontend"
              label="frontend"
              detail="plugin"
            />
          </Composer.Trigger>
          <Composer.Content>
            <Composer.Editor {...editorWords} />
          </Composer.Content>
        </Composer.Root>,
        { wrapper: FakeClock },
      ),
    ).toThrow(/already holds commands/);
  });
});

describe('Composer token detection', () => {
  it('does not offer suggestions for a token that repeats its own trigger', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const user = userEvent.setup();
    render(
      <Composer.Root {...rootWords}>
        {registryTriggers()}
        <Composer.Content>
          <Composer.Popup {...popupWords} />
          <Composer.Editor {...editorWords} />
        </Composer.Content>
      </Composer.Root>,
      { wrapper: FakeClock },
    );
    const prompt = screen.getByRole('textbox', {
      name: /rich prompt composer/i,
    });

    await user.click(prompt);
    await user.keyboard('@front@end');

    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
  });
});

describe('Composer host clock', () => {
  it('stamps a submission with the time of the host clock', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const user = userEvent.setup();
    const submitted = vi.fn();
    const clock = createClock(Date.UTC(2020, 0, 1, 9, 30, 15));

    render(
      <ClockProvider clock={clock}>
        <Composer.Root {...rootWords} onSubmit={submitted}>
          <Composer.Editor {...editorWords} />
        </Composer.Root>
      </ClockProvider>,
    );

    await user.click(screen.getByRole('textbox'));
    await user.keyboard('{Enter}');
    clock.tick(65_000);
    await user.keyboard('{Enter}');

    expect(submitted.mock.calls.map(([submission]) => submission.at)).toEqual([
      new Date(Date.UTC(2020, 0, 1, 9, 30, 15)).toLocaleTimeString(),
      new Date(Date.UTC(2020, 0, 1, 9, 31, 20)).toLocaleTimeString(),
    ]);
  });

  it('reports later state changes only to the current onStateChange', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const user = userEvent.setup();
    const first = vi.fn();
    const second = vi.fn();
    const view = render(
      <Composer.Root
        {...rootWords}
        editorAriaLabel="Message"
        onStateChange={first}
      >
        <Composer.Editor {...editorWords} />
      </Composer.Root>,
      { wrapper: FakeClock },
    );
    const prompt = await screen.findByRole('textbox', { name: 'Message' });
    view.rerender(
      <Composer.Root
        {...rootWords}
        editorAriaLabel="Message"
        onStateChange={second}
      >
        <Composer.Editor {...editorWords} />
      </Composer.Root>,
    );
    first.mockClear();

    await user.click(prompt);
    await user.keyboard('hi');

    expect(first).not.toHaveBeenCalled();
    const [state] = second.mock.lastCall ?? [];
    expect(state.text).toBe('hi');
  });

  it('names an added remote image from the time of the host clock', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const user = userEvent.setup();
    const onStateChange = vi.fn();
    const clock = createClock(Date.UTC(2020, 0, 1));

    render(
      <ClockProvider clock={clock}>
        <Composer.Root {...rootWords} onStateChange={onStateChange}>
          <Composer.AddRemoteImage url={REMOTE_IMAGE_URL}>
            Add remote image
          </Composer.AddRemoteImage>
          <Composer.Editor {...editorWords} />
        </Composer.Root>
      </ClockProvider>,
    );

    await user.click(screen.getByRole('button', { name: /add remote image/i }));

    const [state] = onStateChange.mock.lastCall ?? [];
    expect(state.remoteImages).toEqual([
      {
        id: `remote-image:${Date.UTC(2020, 0, 1)}:${REMOTE_IMAGE_URL}`,
        url: REMOTE_IMAGE_URL,
      },
    ]);
  });
});

describe('Composer accepted media types', () => {
  const IMAGE_TYPES = [
    'image/png',
    'image/jpeg',
    'image/webp',
    'image/gif',
  ] as const;

  function renderImageOnlyComposer() {
    render(
      <Composer.Root {...rootWords} acceptedMediaTypes={IMAGE_TYPES}>
        <Composer.Content>
          <Composer.Attachments {...attachmentsWords} />
          <Composer.Editor {...editorWords} />
          <Composer.Error />
          <Composer.Toolbar>
            <Composer.AttachFiles {...attachFilesWords}>
              Browse image files
            </Composer.AttachFiles>
          </Composer.Toolbar>
        </Composer.Content>
      </Composer.Root>,
      { wrapper: FakeClock },
    );
    return screen.getByRole<HTMLElement>('textbox', {
      name: rootWords.editorAriaLabel,
    });
  }

  function pasteFile(prompt: HTMLElement, file: File) {
    fireEvent.paste(prompt, {
      clipboardData: { files: [file], getData: () => '' },
    });
  }

  it.each([
    new File(['<svg/>'], 'logo.svg', { type: 'image/svg+xml' }),
    new File(['%PDF'], 'labs.pdf', { type: 'application/pdf' }),
  ])('refuses a pasted $name outside the list visibly', async (file) => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const prompt = renderImageOnlyComposer();
    pasteFile(prompt, file);

    expect({
      alert: (await screen.findByRole('alert')).textContent,
      attachments: screen.queryAllByRole('listitem').length,
      draft: prompt.textContent,
    }).toEqual({
      alert: rootWords.unsupportedFileMessage({ name: file.name }),
      attachments: 0,
      draft: '',
    });
  });

  it('refuses a dropped WebM outside the list visibly', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const prompt = renderImageOnlyComposer();
    fireEvent.drop(prompt, {
      dataTransfer: {
        files: [new File(['webm'], 'clip.webm', { type: 'video/webm' })],
        getData: () => '',
      },
    });

    expect({
      alert: (await screen.findByRole('alert')).textContent,
      attachments: screen.queryAllByRole('listitem').length,
      draft: prompt.textContent,
    }).toEqual({
      alert: rootWords.unsupportedFileMessage({ name: 'clip.webm' }),
      attachments: 0,
      draft: '',
    });
  });

  it('attaches a pasted PNG the list names', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const prompt = renderImageOnlyComposer();
    pasteFile(prompt, new File(['png'], 'scan.png', { type: 'image/png' }));

    expect(
      await screen.findByRole('img', { name: '[Image #1]' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('offers the list in the file picker', () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    renderImageOnlyComposer();

    expect(screen.getByLabelText(attachFilesWords.inputLabel)).toHaveAttribute(
      'accept',
      IMAGE_TYPES.join(','),
    );
  });
});

describe('Composer file size limit', () => {
  const MAX_BYTES = 4;
  const fileSizeLimit = {
    maxBytes: MAX_BYTES,
    message: ({
      name,
      maxBytes,
    }: {
      name: string | undefined;
      maxBytes: number;
    }) => `${name ?? 'This file'} is larger than ${maxBytes} bytes`,
  };

  function renderLimitedComposer(props: Partial<ComposerRootProps> = {}) {
    const submissions: ComposerSubmission[] = [];
    render(
      <Composer.Root
        {...rootWords}
        fileSizeLimit={fileSizeLimit}
        onSubmit={(submission) => {
          submissions.push(submission);
          return Promise.resolve();
        }}
        {...props}
      >
        <Composer.Content>
          <Composer.Attachments {...attachmentsWords} />
          <Composer.Editor {...editorWords} />
          <Composer.Error />
          <Composer.Toolbar>
            <Composer.AttachFiles {...attachFilesWords}>
              Browse files
            </Composer.AttachFiles>
          </Composer.Toolbar>
        </Composer.Content>
      </Composer.Root>,
      { wrapper: FakeClock },
    );
    const prompt = screen.getByRole<HTMLElement>('textbox', {
      name: rootWords.editorAriaLabel,
    });
    return { prompt, submissions };
  }

  function oversizePng(name = 'scan.png') {
    return new File(['12345'], name, { type: 'image/png' });
  }

  it('refuses a picked file over the limit in the host sentence and sends no file', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const user = userEvent.setup();
    const { prompt, submissions } = renderLimitedComposer();

    await user.upload(
      screen.getByLabelText(attachFilesWords.inputLabel),
      oversizePng(),
    );
    const alert = (await screen.findByRole('alert')).textContent;
    await user.click(prompt);
    await user.keyboard('hello{Enter}');
    await waitFor(() => expect(submissions).toHaveLength(1));

    expect({
      alert,
      attachments: screen.queryAllByRole('listitem').length,
      files: submissions[0]?.files,
    }).toEqual({
      alert: fileSizeLimit.message({ name: 'scan.png', maxBytes: MAX_BYTES }),
      attachments: 0,
      files: [],
    });
  });

  it('refuses a pasted file over the limit in the host sentence', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { prompt } = renderLimitedComposer();
    fireEvent.paste(prompt, {
      clipboardData: { files: [oversizePng('')], getData: () => '' },
    });

    expect({
      alert: (await screen.findByRole('alert')).textContent,
      attachments: screen.queryAllByRole('listitem').length,
      draft: prompt.textContent,
    }).toEqual({
      alert: fileSizeLimit.message({ name: undefined, maxBytes: MAX_BYTES }),
      attachments: 0,
      draft: '',
    });
  });

  it('refuses a dropped file over the limit in the host sentence', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { prompt } = renderLimitedComposer();
    fireEvent.drop(prompt, {
      dataTransfer: {
        files: [new File(['123456'], 'clip.mp4', { type: 'video/mp4' })],
        getData: () => '',
      },
    });

    expect({
      alert: (await screen.findByRole('alert')).textContent,
      attachments: screen.queryAllByRole('listitem').length,
      draft: prompt.textContent,
    }).toEqual({
      alert: fileSizeLimit.message({ name: 'clip.mp4', maxBytes: MAX_BYTES }),
      attachments: 0,
      draft: '',
    });
  });

  it('attaches a file of exactly the limit', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { prompt } = renderLimitedComposer();
    fireEvent.paste(prompt, {
      clipboardData: {
        files: [new File(['1234'], 'scan.png', { type: 'image/png' })],
        getData: () => '',
      },
    });

    expect(
      await screen.findByRole('img', { name: '[Image #1]' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('says an oversize file of a type outside the list is unsupported, not too large', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { prompt } = renderLimitedComposer({
      acceptedMediaTypes: ['image/png'],
    });
    fireEvent.paste(prompt, {
      clipboardData: {
        files: [new File(['<svg/>'], 'logo.svg', { type: 'image/svg+xml' })],
        getData: () => '',
      },
    });

    expect((await screen.findByRole('alert')).textContent).toBe(
      rootWords.unsupportedFileMessage({ name: 'logo.svg' }),
    );
  });

  it('still writes an oversize file that carries no bytes, such as a CSV, as a mention', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);

    const { prompt } = renderLimitedComposer();
    fireEvent.paste(prompt, {
      clipboardData: {
        files: [new File(['a,b,c'], 'report.csv', { type: 'text/csv' })],
        getData: () => '',
      },
    });

    await waitFor(() => expect(prompt.textContent).toContain('@report.csv'));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

const uploadedImage: ComposerUploadedFile = {
  id: '/uploads/photo.png',
  name: 'photo.png',
  mediaType: 'image/png',
  size: 4,
  url: 'https://files.example.test/photo.png',
};
const uploadedAudio: ComposerUploadedFile = {
  id: '/uploads/note.m4a',
  name: 'note.m4a',
  mediaType: 'audio/mp4',
  size: 6,
  url: 'https://files.example.test/note.m4a',
};

function refusedDraft(
  persistedPrompt: string,
  uploadedFiles: ComposerUploadedFile[],
): ComposerDraftSource {
  return {
    persistedPrompt,
    remoteImages: [],
    pendingPastes: [],
    uploadedFiles,
  };
}

/** Gives a refused send back as a host does once its submit has settled. */
function RestoreRefusedSend({
  label,
  source,
}: {
  label: string;
  source: ComposerDraftSource;
}) {
  const { actions } = useComposer();
  return (
    <button
      type="button"
      onClick={() =>
        actions.restoreSubmittedDraft(source, { error: new Error(label) })
      }
    >
      {label}
    </button>
  );
}

function UploadedFilesScenario({
  draftKey,
  restores,
  send,
}: {
  draftKey?: string;
  restores: { label: string; source: ComposerDraftSource }[];
  send: NonNullable<ComposerRootProps['onSubmit']>;
}) {
  return (
    <Composer.Root {...rootWords} draftKey={draftKey} onSubmit={send}>
      <Composer.Content>
        <Composer.AttachFiles {...attachFilesWords}>
          Browse image files
        </Composer.AttachFiles>
        <Composer.Attachments {...attachmentsWords} />
        <Composer.Editor {...editorWords} />
        <Composer.Error />
      </Composer.Content>
      {restores.map((restore) => (
        <RestoreRefusedSend key={restore.label} {...restore} />
      ))}
    </Composer.Root>
  );
}

function renderUploadedFiles(
  props: Parameters<typeof UploadedFilesScenario>[0],
) {
  const user = userEvent.setup();
  const view = render(<UploadedFilesScenario {...props} />, {
    wrapper: FakeClock,
  });
  return {
    user,
    view,
    prompt: () =>
      screen.getByRole<HTMLElement>('textbox', {
        name: /rich prompt composer/i,
      }),
    tiles: () =>
      within(screen.getByRole('list', { name: 'Attached files' }))
        .getAllByRole('img')
        .map((tile) => ({
          name: tile.getAttribute('aria-label') ?? tile.getAttribute('alt'),
          title: tile.getAttribute('title'),
          src: tile.getAttribute('src'),
        })),
  };
}

describe('Composer uploaded files (#6509)', () => {
  it('shows a restored uploaded file as an attachment and sends it by reference, with no File', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const sent: ComposerSubmission[] = [];
    const { user, prompt, tiles } = renderUploadedFiles({
      restores: [
        { label: 'Refused', source: refusedDraft('compare', [uploadedImage]) },
      ],
      send: (submission) => {
        sent.push(submission);
      },
    });

    await user.click(screen.getByRole('button', { name: 'Refused' }));

    expect({
      tiles: tiles(),
      text: prompt().textContent,
      alert: screen.getByRole('alert').textContent,
    }).toEqual({
      tiles: [
        { name: '[Image #1]', title: 'photo.png', src: uploadedImage.url },
      ],
      text: 'compare',
      alert: 'Refused',
    });
    fireEvent.keyDown(prompt(), { key: 'Enter', code: 'Enter' });
    expect(
      sent.map(({ uploadedFiles, files, items, prompt }) => ({
        uploadedFiles,
        files,
        items,
        prompt,
      })),
    ).toEqual([
      {
        uploadedFiles: [uploadedImage],
        files: [],
        items: [
          { type: 'uploaded_file', file: uploadedImage },
          { type: 'text', text: 'compare', textElements: [] },
        ],
        prompt: 'compare',
      },
    ]);
    expect(
      screen.queryByRole('list', { name: 'Attached files' }),
    ).not.toBeInTheDocument();
  });

  it('does not send a removed uploaded file, and numbers a file attached later after the uploaded files left', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const sent: ComposerSubmission[] = [];
    const { user, prompt, tiles } = renderUploadedFiles({
      restores: [
        {
          label: 'Refused',
          source: refusedDraft('compare', [uploadedImage, uploadedAudio]),
        },
      ],
      send: (submission) => {
        sent.push(submission);
      },
    });
    await user.click(screen.getByRole('button', { name: 'Refused' }));

    await user.click(screen.getByRole('button', { name: 'Remove [Image #1]' }));
    await user.upload(
      screen.getByLabelText('Attach media files'),
      new File(['new'], 'new.png', { type: 'image/png' }),
    );

    await waitFor(() => expect(prompt().textContent).toContain('[Image #2]'));
    expect(tiles().map((tile) => tile.name)).toEqual([
      '[Audio #1]',
      '[Image #2]',
    ]);
    fireEvent.keyDown(prompt(), { key: 'Enter', code: 'Enter' });
    expect(
      sent.map(({ uploadedFiles, files, prompt }) => ({
        uploadedFiles,
        files: files.map((file) => file.name),
        prompt,
      })),
    ).toEqual([
      {
        uploadedFiles: [uploadedAudio],
        files: ['new.png'],
        prompt: 'compare[Image #2]',
      },
    ]);
  });

  it('sends a draft that holds only an uploaded file', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const sent: ComposerSubmission[] = [];
    const { user, prompt } = renderUploadedFiles({
      restores: [
        { label: 'Refused', source: refusedDraft('', [uploadedAudio]) },
      ],
      send: (submission) => {
        sent.push(submission);
      },
    });
    await user.click(screen.getByRole('button', { name: 'Refused' }));

    fireEvent.keyDown(prompt(), { key: 'Enter', code: 'Enter' });

    expect(
      sent.map(({ uploadedFiles, items }) => ({ uploadedFiles, items })),
    ).toEqual([
      {
        uploadedFiles: [uploadedAudio],
        items: [{ type: 'uploaded_file', file: uploadedAudio }],
      },
    ]);
  });

  it('counts an uploaded file as touching the composer, so a later refusal does not replace it', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const { user, prompt, tiles } = renderUploadedFiles({
      restores: [
        { label: 'First refused', source: refusedDraft('', [uploadedImage]) },
        { label: 'Second refused', source: refusedDraft('second', []) },
      ],
      send: () => {},
    });

    await user.click(screen.getByRole('button', { name: 'First refused' }));
    await user.click(screen.getByRole('button', { name: 'Second refused' }));

    expect({
      text: prompt().textContent,
      tiles: tiles().map((tile) => tile.name),
      alert: screen.getByRole('alert').textContent,
    }).toEqual({
      text: '',
      tiles: ['[Image #1]'],
      alert: 'Second refused',
    });
  });

  it('gives its uploaded files back when the send rejects', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const { user, prompt, tiles } = renderUploadedFiles({
      restores: [
        {
          label: 'Refused',
          source: refusedDraft('compare', [uploadedImage, uploadedAudio]),
        },
      ],
      send: () => Promise.reject(new Error('Upload failed')),
    });
    await user.click(screen.getByRole('button', { name: 'Refused' }));

    fireEvent.keyDown(prompt(), { key: 'Enter', code: 'Enter' });

    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toBe('Upload failed'),
    );
    expect({ text: prompt().textContent, tiles: tiles() }).toEqual({
      text: 'compare',
      tiles: [
        { name: '[Image #1]', title: 'photo.png', src: uploadedImage.url },
        { name: '[Audio #2]', title: 'note.m4a', src: null },
      ],
    });
  });

  it('keeps a stored draft of only uploaded files across a remount', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const draftKey = `draft-${crypto.randomUUID()}`;
    stack.defer(() => localStorage.removeItem(`composer-draft:v1:${draftKey}`));
    const first = renderUploadedFiles({
      draftKey,
      restores: [
        { label: 'Refused', source: refusedDraft('', [uploadedAudio]) },
      ],
      send: () => {},
    });
    await first.user.click(screen.getByRole('button', { name: 'Refused' }));
    first.view.unmount();

    const second = renderUploadedFiles({
      draftKey,
      restores: [],
      send: () => {},
    });

    expect({
      text: second.prompt().textContent,
      tiles: second.tiles(),
    }).toEqual({
      text: '',
      tiles: [{ name: '[Audio #1]', title: 'note.m4a', src: null }],
    });
  });

  it('gives a sent file the host stored back as an uploaded file, matched by the File itself, and keeps the other as its atom (#6553)', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const sent: ComposerSubmission[] = [];
    const { user, prompt, tiles } = renderUploadedFiles({
      restores: [],
      send: (submission, context) => {
        sent.push(submission);
        if (sent.length > 1) return;
        context.uploaded(submission.files[1], uploadedImage);
        return Promise.reject(new Error('Refused'));
      },
    });
    await user.upload(screen.getByLabelText('Attach media files'), [
      new File(['aa'], 'shot.png', { type: 'image/png' }),
      new File(['bbbb'], 'shot.png', { type: 'image/png' }),
    ]);
    await waitFor(() => expect(prompt().textContent).toContain('[Image #2]'));
    await user.click(prompt());
    await user.keyboard('compare');

    fireEvent.keyDown(prompt(), { key: 'Enter', code: 'Enter' });

    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toBe('Refused'),
    );
    expect({
      text: prompt().textContent,
      tiles: tiles().map(({ name, title, src }) => ({
        name,
        title,
        receipt: src === uploadedImage.url,
      })),
    }).toEqual({
      text: '[Image #2]  compare',
      tiles: [
        { name: '[Image #1]', title: 'photo.png', receipt: true },
        { name: '[Image #2]', title: 'shot.png', receipt: false },
      ],
    });
    fireEvent.keyDown(prompt(), { key: 'Enter', code: 'Enter' });
    expect(
      sent.map(({ uploadedFiles, files, prompt }) => ({
        uploadedFiles,
        files: files.map((file) => file.size),
        prompt,
      })),
    ).toEqual([
      {
        uploadedFiles: [],
        files: [2, 4],
        prompt: '[Image #1] [Image #2] compare',
      },
      {
        uploadedFiles: [uploadedImage],
        files: [2],
        prompt: '[Image #2]  compare',
      },
    ]);
  });

  it('refuses to take a File the send did not attach as uploaded (#6553)', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const refusals: unknown[] = [];
    const { user, prompt } = renderUploadedFiles({
      restores: [],
      send: (_submission, context) => {
        try {
          context.uploaded(
            new File(['x'], 'other.png', { type: 'image/png' }),
            uploadedImage,
          );
        } catch (error) {
          refusals.push(error instanceof Error ? error.message : error);
        }
      },
    });
    await user.upload(
      screen.getByLabelText('Attach media files'),
      new File(['aa'], 'shot.png', { type: 'image/png' }),
    );
    await waitFor(() => expect(prompt().textContent).toContain('[Image #1]'));

    fireEvent.keyDown(prompt(), { key: 'Enter', code: 'Enter' });

    expect(refusals).toEqual(['other.png was not attached to this send.']);
  });

  it('keeps uploaded files out of the prompt history', async () => {
    using stack = new DisposableStack();
    stack.defer(cleanup);
    const { user, prompt } = renderUploadedFiles({
      restores: [
        { label: 'Refused', source: refusedDraft('compare', [uploadedImage]) },
      ],
      send: () => {},
    });
    await user.click(screen.getByRole('button', { name: 'Refused' }));
    fireEvent.keyDown(prompt(), { key: 'Enter', code: 'Enter' });
    await waitFor(() => expect(prompt().textContent).toBe(''));

    fireEvent.keyDown(prompt(), { key: 'ArrowUp', code: 'ArrowUp' });

    await waitFor(() => expect(prompt().textContent).toBe('compare'));
    expect(
      screen.queryByRole('list', { name: 'Attached files' }),
    ).not.toBeInTheDocument();
  });
});
