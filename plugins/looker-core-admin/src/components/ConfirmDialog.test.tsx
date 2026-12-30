import { renderInTestApp } from '@backstage/test-utils';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { noEmail } from '../__testUtils__/testData';
import { ConfirmDialog } from './ConfirmDialog';

jest.setTimeout(30_000);

const open = async (onConfirm: () => Promise<unknown>) => {
  const onClose = jest.fn();
  await renderInTestApp(
    <ConfirmDialog
      title="Do it?"
      effect="It is done."
      confirm="Do it"
      onConfirm={onConfirm}
      onDone={() => {}}
      onRefused={() => {}}
      onClose={onClose}
    />,
  );
  const dialog = screen.getByRole('dialog');
  const button = (name: string) => within(dialog).getByRole('button', { name });
  return { dialog, button, onClose };
};

describe('ConfirmDialog', () => {
  it('cannot be left while the action runs', async () => {
    const h = await open(() => new Promise(() => {}));
    await userEvent.click(h.button('Do it'));
    expect(h.button('Cancel')).toBeDisabled();
    await userEvent.keyboard('{Escape}');
    expect(h.onClose).not.toHaveBeenCalled();
  });

  it('says on leaving that nothing was refused', async () => {
    const h = await open(async () => {});
    await userEvent.click(h.button('Cancel'));
    expect(h.onClose).toHaveBeenCalledWith(false);
  });

  it('announces a failure, and says on leaving that there was one', async () => {
    const h = await open(async () => {
      throw new Error('lost');
    });
    await userEvent.click(h.button('Do it'));
    expect(within(h.dialog).getByRole('alert')).toHaveTextContent('lost');
    await userEvent.click(h.button('Cancel'));
    expect(h.onClose).toHaveBeenCalledWith(true);
  });

  it('shows the message of an answer whose details are no list', async () => {
    const h = await open(async () => {
      throw noEmail();
    });
    await userEvent.click(h.button('Do it'));
    expect(within(h.dialog).getByRole('alert')).toHaveTextContent(
      'has no e-mail in the catalog',
    );
  });
});
