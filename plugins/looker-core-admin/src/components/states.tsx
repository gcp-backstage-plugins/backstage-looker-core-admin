/** The states every view shares: loading, a failed read, no access, shadow mode. */
import { Alert, Box, Button, Text } from '@backstage/ui';
import { EmptyState } from '@gcp-backstage/backstage-plugin-gcp-core-react';
import type { ReactNode } from 'react';
import type { ErrorText } from './format';

export function Loading(props: { what: string }) {
  return (
    <Box p="4">
      <Text role="status" as="p">
        Loading {props.what}…
      </Text>
    </Box>
  );
}

/** A read that failed: what it means, the error code and a retry. */
export function LoadError(props: {
  what: string;
  error: ErrorText;
  onRetry: () => void;
}) {
  const { what, error } = props;
  let text = `${what} could not be loaded (${error.code}): ${error.message}`;
  if (error.status === 401) {
    text = `Your session has expired: sign in again, then retry (${error.code}).`;
  } else if (error.status === 403) {
    text = `You do not have permission to see ${what.toLowerCase()} (${
      error.code
    }).`;
  }
  return (
    <Alert
      role="alert"
      status="danger"
      icon
      title={text}
      customActions={
        <Button size="small" variant="secondary" onPress={props.onRetry}>
          Retry
        </Button>
      }
    />
  );
}

export function ReadState<T>(props: {
  what: string;
  load: {
    data?: T;
    error?: ErrorText;
    stale?: boolean;
    other?: boolean;
    reload: () => void;
  };
  children: (data: T) => ReactNode;
}) {
  const { data, error, stale, other, reload } = props.load;
  // What answers an earlier question is never shown under a new one.
  if (error && !other) {
    return <LoadError what={props.what} error={error} onRetry={reload} />;
  }
  if (data === undefined || other) {
    return <Loading what={props.what.toLowerCase()} />;
  }
  // Read again after an action: what is shown stays, marked busy, so that nothing jumps under the reader.
  return <div aria-busy={stale || undefined}>{props.children(data)}</div>;
}

export function NotThisView() {
  return (
    <Alert
      role="alert"
      status="warning"
      icon
      title="You may not open this view: your permissions do not allow it, or it does not exist. Choose one above, or ask the administrators of your portal."
    />
  );
}

export function NoAccess() {
  return (
    <EmptyState
      title="You have no access here"
      description="Ask the administrators of your Backstage portal for the Looker permissions."
    />
  );
}

export function ShadowBanner() {
  return (
    <Alert
      status="warning"
      icon
      title="Shadow mode is on: changes are recorded and audited, not applied. Looker access does not change yet."
    />
  );
}
