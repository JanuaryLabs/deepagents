#!/usr/bin/env node
import {
  Build,
  MergeUpstream,
  NewestRelease,
  type Push,
  Step,
  prePush,
} from '@zukhruf/git-hooks';

class DocsReminder extends Step<Push> {
  readonly name = 'docs';

  async run() {
    return this.pass(
      'Run /update-docs to sync documentation with your changes',
    );
  }
}

await prePush([
  new MergeUpstream(),
  new NewestRelease({ scopes: ['@zukhruf', '@testrig'] }),
  new Build({ targets: ['lint', 'build', 'typecheck', 'api-report'] }),
  new DocsReminder(),
]);
