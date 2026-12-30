/** The states every view shares: loading, a failed read, no access, shadow mode. */
import { Alert, Box, Button, Text } from '@backstage/ui';
import { EmptyState } from '@gcp-backstage/backstage-plugin-gcp-core-react';
import { ReactNode, useEffect, useRef } from 'react';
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

/** A read that failed: what it means, the error code and a retry. `old`: an earlier answer is still shown. */
export function LoadError(props: {
  what: string;
  error: ErrorText;
  onRetry: () => void;
  old?: boolean;
  retrying?: boolean;
}) {
  const { what, error } = props;
  let text = `${what} could not be loaded (${error.code}): ${error.message}`;
  // Also a 401: the signed-in person has no usable e-mail in the catalog. gcp-core then names their User entity in
  // `details`; its message names the field.
  if (
    error.status === 401 &&
    error.code === 'UNAUTHENTICATED' &&
    ((error.details as { userEntityRef?: string } | undefined)?.userEntityRef ||
      error.message.includes('spec.profile.email'))
  ) {
    text = `${text.replace(
      /\.$/,
      '',
    )}. Signing in again does not change this. Send this message to the people who maintain your Backstage catalog: the e-mail of your User entity (spec.profile.email) has to be checked.`;
  } else if (error.status === 401) {
    text = `Your session has expired: sign in again, then retry (${error.code}).`;
  } else if (error.status === 403) {
    text = `You do not have permission to see ${what.toLowerCase()} (${
      error.code
    }).`;
  }
  if (props.old) text = `${text} What is shown below was read earlier.`;
  return (
    <Alert
      role="alert"
      status="danger"
      icon
      title={text}
      customActions={
        // Not disabled nor "pending" while it reads: it keeps the focus it has.
        <Button size="small" variant="secondary" onPress={props.onRetry}>
          {props.retrying ? 'Retrying…' : 'Retry'}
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
  const failed = other ? undefined : error;
  const shown = other ? undefined : data;
  const box = useRef<HTMLDivElement>(null);
  const retried = useRef(false);
  useEffect(() => {
    if (!retried.current || failed || shown === undefined) return;
    retried.current = false;
    // Retry went with the error: what it read takes the focus it held.
    if (document.activeElement === document.body) box.current?.focus();
  }, [failed, shown]);
  return (
    <div
      ref={box}
      tabIndex={-1}
      style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
    >
      {failed && (
        <LoadError
          what={props.what}
          error={failed}
          old={shown !== undefined}
          retrying={stale}
          onRetry={() => {
            retried.current = true;
            reload();
          }}
        />
      )}
      {/* Read again after an action: what is shown stays, marked busy, so that nothing jumps under the reader. */}
      {shown !== undefined && (
        <div aria-busy={stale || undefined}>{props.children(shown)}</div>
      )}
      {shown === undefined && !failed && (
        <Loading what={props.what.toLowerCase()} />
      )}
    </div>
  );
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
