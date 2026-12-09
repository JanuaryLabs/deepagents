import { defineSandbox } from '@deepagents/agent';
import { VirtualSandboxEnvironment } from '@deepagents/sandbox/virtual';

/**
 * The specialist does not need the root turn's Docker workspace. A private
 * in-memory sandbox satisfies the agent contract without creating a second
 * container or leaking filesystem state between parent and child.
 */
export default defineSandbox(new VirtualSandboxEnvironment(), {
  uploadDirectory: {
    source: import.meta.dirname,
    include: 'skills/**/*',
  },
});
