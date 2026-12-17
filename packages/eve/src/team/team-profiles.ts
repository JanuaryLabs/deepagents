import type { DynamicModelContext, DynamicSentinel } from 'eve';
import type { DynamicContext } from 'eve/instructions';
import { type DynamicModelResult, defineDynamic } from 'eve/models';
import type {
  SandboxEnvironment,
  SandboxSelector,
  SandboxSession,
} from 'eve/sandbox';
import {
  type DynamicSkillResult,
  type SkillPackageDefinition,
  defineDynamic as defineDynamicSkills,
} from 'eve/skills';
import {
  type DynamicToolResult,
  type DynamicToolSet,
  defineDynamic as defineDynamicTools,
} from 'eve/tools';

import type { ContextFragment } from '@deepagents/context';
import type { StoppableSandboxEnvironment } from '@deepagents/sandbox';
import { ConversationNotFoundError } from '@deepagents/sessions';

import { fragmentInstructions } from '../instructions/index.ts';
import type { SessionMirror } from '../mirror/index.ts';
import type { DeepagentsSandboxProfile } from '../sandbox/index.ts';

/**
 * One agent type of the team, as an agent declaration of the old engine was:
 * a session of this profile runs with its model, instructions, tools, skills
 * and sandbox, and may spawn only its own subagents.
 */
export interface TeamProfile {
  /** The agent type, which a child's lineage keeps as its `declarationName`. */
  readonly name: string;
  /** What `spawn_agent` tells an agent that may spawn this type. */
  readonly description?: string;
  /** What eve's dynamic `model` returns: a model, or a selection that carries its context window and settings. */
  readonly model: DynamicModelResult;
  /** Rendered as the system instructions, as `fragmentInstructions` renders them. */
  readonly instructions: readonly ContextFragment[];
  /** eve tools, eve's own built-ins (`eve/tools/bash`) included when the agent sets `defaultTools: false`. */
  readonly tools?: DynamicToolSet;
  readonly skills?: Readonly<Record<string, SkillPackageDefinition>>;
  /** The names of the profiles this one may spawn. */
  readonly subagents?: readonly string[];
  /** Where this profile's sessions live; a profile without one shares the root's. */
  readonly sandbox?: StoppableSandboxEnvironment;
}

export interface TeamProfilesOptions {
  /** Opened on a session's first read of its profile, so `eve build` loads the dynamics without a database. */
  readonly mirror: () => Promise<SessionMirror>;
  /** The profile of every root session, and of a session the mirror does not hold. */
  readonly root: TeamProfile;
  /** The other agent types. */
  readonly profiles: readonly TeamProfile[];
}

/** What a dynamic reads to find its session's profile. */
type ProfileContext = Pick<DynamicModelContext, 'session' | 'memo'>;

/**
 * The team's agent types as eve dynamics, for the agent's files: `model` for
 * `agent.ts`'s `model` field, `instructions` for an `agent/instructions/`
 * file, `tools` for an `agent/tools/` file and `skills` for an
 * `agent/skills/` file, plus `sandbox(environment)` for `agent/sandbox.ts`.
 */
export interface TeamProfiles {
  readonly root: TeamProfile;
  /** The profile named `name`; throws for a name no profile has. */
  get(name: string): TeamProfile;
  /** The session's profile, read once per session from the mirror's lineage. */
  resolve(ctx: ProfileContext): Promise<TeamProfile>;
  readonly model: DynamicSentinel<DynamicModelResult, DynamicModelContext>;
  readonly instructions: ReturnType<typeof fragmentInstructions>;
  readonly tools: DynamicSentinel<DynamicToolResult, DynamicContext>;
  readonly skills: DynamicSentinel<DynamicSkillResult, DynamicContext>;
  /** Each profile's environment by its name, for `DeepagentsSandbox.environment({ environments })`. */
  readonly environments: Readonly<Record<string, StoppableSandboxEnvironment>>;
  /** The selector that opens a session's sandbox in its profile's environment. */
  sandbox(
    environment: SandboxEnvironment<DeepagentsSandboxProfile, SandboxSession>,
  ): SandboxSelector;
}

/**
 * The team's agent types (#8947). eve 1.16.0 runs every detached session as
 * the app's one agent, so a profile is chosen per session inside it: each
 * dynamic reads the session's lineage in the mirror, where a spawn registers
 * a child with its agent type before its first turn (ADR 0009, race 1). A
 * root session, and a session the mirror does not hold, has the root profile.
 * Every name is unique and every subagent names a profile, as the old
 * engine's declaration registry required.
 */
export function teamProfiles(options: TeamProfilesOptions): TeamProfiles {
  const { root } = options;
  const byName = new Map<string, TeamProfile>();
  for (const profile of [root, ...options.profiles]) {
    if (profile.name.trim() === '') {
      throw new Error('teamProfiles: a profile name cannot be empty');
    }
    if (profile.name !== profile.name.trim()) {
      throw new Error(
        `teamProfiles: profile name "${profile.name}" must not contain surrounding whitespace`,
      );
    }
    if (byName.has(profile.name)) {
      throw new Error(`teamProfiles: duplicate profile name "${profile.name}"`);
    }
    byName.set(profile.name, profile);
  }
  for (const profile of byName.values()) {
    for (const subagent of profile.subagents ?? []) {
      if (!byName.has(subagent)) {
        throw new Error(
          `teamProfiles: profile "${profile.name}" names subagent "${subagent}", which is no profile`,
        );
      }
    }
  }
  const environments = placed(root, byName);

  function get(name: string): TeamProfile {
    const profile = byName.get(name);
    if (profile === undefined) {
      throw new Error(`teamProfiles: no profile is named "${name}"`);
    }
    return profile;
  }

  /** The session's profile name, as its lineage in the mirror says. */
  async function lookup(sessionId: string): Promise<string> {
    const mirror = await options.mirror();
    try {
      const thread = await mirror.thread(sessionId);
      return thread.parentChatId === null ? root.name : thread.declarationName;
    } catch (error) {
      if (error instanceof ConversationNotFoundError) return root.name;
      throw error;
    }
  }

  async function resolve(ctx: ProfileContext): Promise<TeamProfile> {
    return get(
      await ctx.memo(['team-profile', ctx.session.id], () =>
        lookup(ctx.session.id),
      ),
    );
  }

  return {
    root,
    get,
    resolve,
    model: defineDynamic(async (ctx) => (await resolve(ctx)).model),
    instructions: fragmentInstructions(
      async (ctx) => (await resolve(ctx)).instructions,
    ),
    tools: defineDynamicTools(
      async (ctx) => (await resolve(ctx)).tools ?? null,
    ),
    skills: defineDynamicSkills(
      async (ctx) => (await resolve(ctx)).skills ?? null,
    ),
    environments,
    sandbox:
      (environment) =>
      async ({ session }) =>
        environment.open({ profile: await lookup(session.id) }),
  };
}

/** Each profile's environment: its own, or the root's for a profile without one. */
function placed(
  root: TeamProfile,
  byName: ReadonlyMap<string, TeamProfile>,
): Readonly<Record<string, StoppableSandboxEnvironment>> {
  const profiles = [...byName.values()];
  if (profiles.every((profile) => profile.sandbox === undefined)) return {};
  const shared = root.sandbox;
  if (shared === undefined) {
    throw new Error(
      `teamProfiles: a profile names a sandbox, so the root profile "${root.name}" needs one for the profiles that name none`,
    );
  }
  return Object.fromEntries(
    profiles.map((profile) => [profile.name, profile.sandbox ?? shared]),
  );
}
