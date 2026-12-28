/** An action went through or was refused, and the read that follows fails: nothing the reader had is taken away. */
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { LookerApiError } from '../api';
import {
  accessRequest,
  fakeApi,
  me,
  renderPage,
  VIEW,
  violations,
} from '../__testUtils__/testData';

const LABEL = 'Development · domain-alpha · Viewer';
const seat = {
  id: 's1',
  groupId: VIEW,
  userEmail: 'user-001@example.com',
  status: 'active',
  provisionedAt: '2026-11-02T09:00:00.000Z',
};
const lost = () => new LookerApiError('NETWORK', 'Could not be reached');

jest.setTimeout(30_000);

/** Answers the first time, then the connection is lost until `back`. */
function once<T>(value: T) {
  const state = { back: false };
  const read = jest.fn(async () => {
    if (read.mock.calls.length > 1 && !state.back) throw lost();
    return value;
  });
  return { read, state };
}

const toldOld = () => screen.getByText(/What is shown below was read earlier/);

describe('a read that fails after an action', () => {
  it('keeps what was read, told as old, and the result, which has the focus', async () => {
    const { read } = once(me({ requests: [accessRequest()] }));
    await renderPage(
      fakeApi({
        getMe: read,
        withdrawRequest: async () => accessRequest({ status: 'withdrawn' }),
      }),
    );
    await userEvent.click(
      screen.getByRole('button', { name: `Withdraw the request for ${LABEL}` }),
    );
    await userEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', {
        name: 'Withdraw',
      }),
    );
    await waitFor(() => expect(toldOld()).toBeInTheDocument());
    expect(screen.getByRole('alert')).toHaveTextContent('NETWORK');
    expect(
      screen.getByRole('heading', { name: 'My open requests' }),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(document.activeElement).toHaveTextContent('Request withdrawn.'),
    );
    // The page: react-aria leaves its announcements beside it in the body.
    expect(await violations(screen.getByRole('main'))).toEqual([]);
  });

  it('keeps the dialog and the typed reason when the connection is lost', async () => {
    const { read } = once(me({ seats: [seat] }));
    await renderPage(
      fakeApi({
        getMe: read,
        createRequest: async () => {
          throw lost();
        },
      }),
    );
    await userEvent.click(
      screen.getByRole('button', { name: `Give up this seat: ${LABEL}` }),
    );
    const dialog = screen.getByRole('dialog');
    await userEvent.type(within(dialog).getByRole('textbox'), 'Moved team');
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Give up the seat' }),
    );
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    await within(dialog).findByRole('alert');
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(within(dialog).getByRole('textbox')).toHaveValue('Moved team');
    expect(dialog).toContainElement(document.activeElement as HTMLElement);
  });

  it('keeps "Sent" after a request', async () => {
    const { read } = once(me());
    await renderPage(
      fakeApi({
        getMe: read,
        previewRequest: async () => ({ outcome: 'pending_approval' }),
        createRequest: async () => accessRequest(),
      }),
    );
    await userEvent.click(screen.getByRole('button', { name: /Environment/ }));
    await userEvent.click(
      await screen.findByRole('option', { name: 'Development' }),
    );
    await userEvent.click(
      screen.getByRole('button', { name: /Team and tier/ }),
    );
    await userEvent.click(
      await screen.findByRole('option', { name: 'domain-alpha · Viewer' }),
    );
    await userEvent.type(
      screen.getByRole('textbox', { name: /Why you need/ }),
      'Dashboards',
    );
    await userEvent.click(
      screen.getByRole('button', { name: 'Send the request' }),
    );
    await waitFor(() => expect(toldOld()).toBeInTheDocument());
    expect(screen.getByText(/^Sent\./)).toBeInTheDocument();
    expect(document.activeElement).not.toBe(document.body);
  });

  it('keeps the focus on Retry while it fails, then gives it to what was read', async () => {
    const { read, state } = once(me({ requests: [accessRequest()] }));
    await renderPage(
      fakeApi({
        getMe: read,
        withdrawRequest: async () => accessRequest({ status: 'withdrawn' }),
      }),
    );
    await userEvent.click(
      screen.getByRole('button', { name: `Withdraw the request for ${LABEL}` }),
    );
    await userEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', {
        name: 'Withdraw',
      }),
    );
    const retry = await screen.findByRole('button', { name: 'Retry' });
    await waitFor(() =>
      expect(document.activeElement).toHaveAttribute('role', 'status'),
    );
    retry.focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(read).toHaveBeenCalledTimes(3));
    expect(screen.getByRole('button', { name: /^Retry/ })).toBe(retry);
    expect(document.activeElement).toBe(retry);
    state.back = true;
    await userEvent.keyboard('{Enter}');
    await waitFor(() =>
      expect(screen.queryByRole('alert')).not.toBeInTheDocument(),
    );
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toContainElement(
      screen.getByRole('heading', { name: 'My seats' }),
    );
  });

  it('after a first load that failed, Retry hands the focus to what it read', async () => {
    const getMe = jest
      .fn()
      .mockRejectedValueOnce(lost())
      .mockResolvedValue(me());
    await renderPage(fakeApi({ getMe }));
    screen.getByRole('button', { name: 'Retry' }).focus();
    await userEvent.keyboard('{Enter}');
    const heading = await screen.findByRole('heading', { name: 'My seats' });
    await waitFor(() =>
      expect(document.activeElement).toContainElement(heading),
    );
  });
});
