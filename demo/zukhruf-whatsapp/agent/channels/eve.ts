import { eveChannel } from 'eve/channels/eve';

import { operator } from '../lib/operator.ts';

/** eve's session routes, through which the group host reads each member's stream. */
export default eveChannel({ auth: [operator] });
