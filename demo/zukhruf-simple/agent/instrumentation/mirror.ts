import { mirrorInstrumentation } from '@deepagents/eve/mirror';

import { mirror } from '../lib/mirror.ts';

/** The mirror's leader in this eve process. */
export default mirrorInstrumentation(mirror);
