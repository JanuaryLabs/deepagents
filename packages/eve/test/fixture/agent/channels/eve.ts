import { httpBasic } from 'eve/channels/auth';
import { eveChannel } from 'eve/channels/eve';

export default eveChannel({
  auth: [
    httpBasic({
      username: 'test',
      password: process.env.TEST_EVE_PASSWORD ?? '',
    }),
  ],
});
