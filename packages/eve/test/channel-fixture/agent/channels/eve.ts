import { operatorChannel } from '@deepagents/eve/mirror';

/** The mirror's operator also reads `GET /eve/v1/info`, the test's oracle of the agent's name. */
export default operatorChannel({
  username: 'test',
  password: process.env.TEST_EVE_PASSWORD ?? '',
});
