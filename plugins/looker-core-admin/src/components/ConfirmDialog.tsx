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
import { errorText, type ErrorText } from './format';
import { words } from './text';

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
  onClose: () => void;
}) {
  const form = useId();
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ErrorText>();
  const least = props.reason?.minLength ?? 1;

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
    }
  };

  return (
    <Dialog
      isOpen
      onOpenChange={open => {
        if (!open && !busy) props.onClose();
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
                title={`${words(error.code)} ${error.message} (${error.code})`}
              />
            )}
          </Flex>
        </form>
      </DialogBody>
      <DialogFooter>
        <Button variant="secondary" isDisabled={busy} onPress={props.onClose}>
          Cancel
        </Button>
        <Button
          type="submit"
          form={form}
          destructive={props.destructive}
          isPending={busy}
        >
          {props.confirm}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
