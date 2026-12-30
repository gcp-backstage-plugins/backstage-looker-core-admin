import { render, screen } from '@testing-library/react';
import { LoadError, ReadState } from './states';

const read = (load: Partial<Parameters<typeof ReadState<string>>[0]['load']>) =>
  render(
    <ReadState<string> what="Your list" load={{ reload: () => {}, ...load }}>
      {data => <p>{data}</p>}
    </ReadState>,
  );
const error = { code: 'NETWORK', message: 'Lost' };

describe('ReadState', () => {
  it('never shows what answers an earlier question, nor its failure', () => {
    read({ data: 'earlier', error, other: true, stale: true });
    expect(screen.queryByText('earlier')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Loading your list');
  });

  it('marks what is read again as busy, and only then', () => {
    const view = read({ data: 'kept', stale: true });
    expect(screen.getByText('kept').parentElement).toHaveAttribute(
      'aria-busy',
      'true',
    );
    view.unmount();
    read({ data: 'kept' });
    expect(screen.getByText('kept').parentElement).not.toHaveAttribute(
      'aria-busy',
    );
  });

  it('says that it is reading again after a failure, on the button kept', () => {
    read({ error, stale: true });
    expect(
      screen.getByRole('button', { name: 'Retrying…' }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/read earlier/)).not.toBeInTheDocument();
  });
});

describe('a read refused with 401', () => {
  const TODO =
    'Signing in again does not change this. Send this message to the people who maintain your Backstage catalog: the e-mail of your User entity (spec.profile.email) has to be checked.';

  const shown = (message: string, details?: unknown) => {
    render(
      <LoadError
        what="Your access"
        error={{ code: 'UNAUTHENTICATED', message, status: 401, details }}
        onRetry={() => {}}
      />,
    );
    return screen.getByRole('alert');
  };

  // The answer of the started backend: plugin.test.ts.
  it('gives the cause, and what to do, to a person without a catalog e-mail', () => {
    const alert = shown(
      'The signed-in user has no e-mail in the catalog (spec.profile.email)',
    );
    expect(alert).toHaveTextContent(
      `has no e-mail in the catalog (spec.profile.email). ${TODO}`,
    );
    expect(alert).not.toHaveTextContent('session has expired');
  });

  it('knows the case by the User entity named, whatever the words', () => {
    const alert = shown('Someone else’s words', {
      userEntityRef: 'user:default/nameless',
    });
    expect(alert).toHaveTextContent(`Someone else’s words. ${TODO}`);
    expect(alert).not.toHaveTextContent('session has expired');
  });

  it('says that the session has expired when it has', () => {
    expect(shown('Sign-in required')).toHaveTextContent(
      'Your session has expired: sign in again, then retry (UNAUTHENTICATED).',
    );
  });
});
