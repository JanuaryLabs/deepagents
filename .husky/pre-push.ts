#!/usr/bin/env node
import {
  Build,
  MergeUpstream,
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
  new Build({ targets: ['lint', 'build', 'typecheck'] }),
  new DocsReminder(),
]);
