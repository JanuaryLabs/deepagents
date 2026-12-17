import { operatorChannel } from '@deepagents/eve/mirror';

import { operator } from '../lib/operator.ts';

/** eve's session routes, for the mirror's client. */
export default operatorChannel(operator);
