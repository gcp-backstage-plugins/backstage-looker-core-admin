/** A confirmation, with a mandatory reason when one is asked: one call however often it is pressed. */
import {
  Alert,
  Button,
  Dialog,
  DialogBody,
  DialogFooter,
  DialogHeader,
  Flex,
  Text,
  TextAreaField,
} from '@backstage/ui';
import { FormEvent, useId, useState } from 'react';
import { errorText, type ErrorText, fieldErrors } from './format';
import { words } from './text';

const GONE = [
  'NOT_PENDING',
  'NOT_FOUND',
  'NOT_APPROVED',
  'NOT_A_MEMBER',
  'NOT_CANCELLABLE',
  'NOT_AN_APPROVER',
  'CONFLICT',
  'DUPLICATE_REQUEST',
  'ALREADY_MEMBER',
];

export function ConfirmDialog(props: {
  title: string;
  /** What confirming does. */
  effect: string;
  confirm: string;
  destructive?: boolean;
  /** Asks for a reason, at least `minLength` characters. */
  reason?: { label: string; minLength?: number };
  onConfirm: (reason: string) => Promise<unknown>;
  onDone: () => void;
  /** Called after a refusal too: what was read before the action may not be true anymore. */
  onRefused: () => void;
  /** `refused`: an attempt failed, and what it acted on may be gone. */
  onClose: (refused: boolean) => void;
}) {
  const form = useId();
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ErrorText>();
  const least = props.reason?.minLength ?? 1;
  // What was to be acted on is not as it was: there is nothing left to confirm.
  const gone = !!error && GONE.includes(error.code);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await props.onConfirm(reason.trim());
      props.onDone();
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
      props.onRefused();
    }
  };

  return (
    <Dialog
      isOpen
      onOpenChange={open => {
        if (!open && !busy) props.onClose(!!error);
      }}
      width={520}
    >
      <DialogHeader>{props.title}</DialogHeader>
      <DialogBody>
        <form id={form} onSubmit={submit}>
          <Flex direction="column" gap="3">
            <Text as="p">{props.effect}</Text>
            {props.reason && (
              <TextAreaField
                label={props.reason.label}
                value={reason}
                onChange={setReason}
                isRequired
                validate={value =>
                  value.trim().length >= least ||
                  (least > 1
                    ? `Write at least ${least} characters.`
                    : 'Write a reason.')
                }
              />
            )}
            {error && (
              <Alert
                role="alert"
                status="danger"
                icon
                title={[
                  words(error.code),
                  fieldErrors(error) || error.message,
                  `(${error.code})`,
                ].join(' ')}
              />
            )}
          </Flex>
        </form>
      </DialogBody>
      <DialogFooter>
        <Button
          variant="secondary"
          isDisabled={busy}
          onPress={() => props.onClose(!!error)}
        >
          {gone ? 'Close' : 'Cancel'}
        </Button>
        {!gone && (
          <Button
            type="submit"
            form={form}
            destructive={props.destructive}
            isPending={busy}
          >
            {props.confirm}
          </Button>
        )}
      </DialogFooter>
    </Dialog>
  );
}
