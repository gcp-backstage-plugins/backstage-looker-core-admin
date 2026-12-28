import { render, screen } from '@testing-library/react';
import { ReadState } from './states';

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
