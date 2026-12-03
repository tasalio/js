import { Form, useLoaderData } from 'react-router';
import { logger, startSpan } from '@tasalio/react-router';
import { captureMessage } from '@tasalio/react-router/client';
import type { Route } from './+types/user';

export async function loader({ params }: Route.LoaderArgs) {
  return startSpan('load user', async () => {
    logger.info('loading user', { id: params.id });
    return { id: params.id };
  });
}

export async function action() {
  throw new Error('action failed');
}

export default function User() {
  const { id } = useLoaderData<typeof loader>();
  return (
    <Form method="post">
      <h1 id="name">User {id}</h1>
      <button id="save" type="submit" onClick={() => captureMessage('saving')}>Save</button>
    </Form>
  );
}
