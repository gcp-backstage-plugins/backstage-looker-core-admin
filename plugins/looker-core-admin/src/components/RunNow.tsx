/** "Run now": starts the scheduled read and shows what it did. */
import { useApi } from '@backstage/core-plugin-api';
import { Alert, Button, Flex, Text } from '@backstage/ui';
import type {
  JobRunDto,
  LookerContext,
} from '@gcp-backstage/backstage-plugin-looker-core-admin-common';
import { useEffect, useRef, useState } from 'react';
import { lookerApiRef } from '../api';
import { errorText, type ErrorText } from './format';
import { RunResult } from './RunResult';

const EVERY_MS = 2_000;
const TRIES = 30;

export function RunNow(props: {
  context: LookerContext;
  /** When the run is over: what is shown beside may have changed. */
  onDone: () => void;
}) {
  const api = useApi(lookerApiRef);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<string>();
  const [run, setRun] = useState<JobRunDto>();
  const [failed, setFailed] = useState<ErrorText>();
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
    };
  }, []);

  const start = async () => {
    setBusy(true);
    setRun(undefined);
    setFailed(undefined);
    setSaid('Running.');
    try {
      const { jobRunId } = await api.runSync();
      for (let i = 0; i < TRIES && here.current; i += 1) {
        const read = await api.getJob(jobRunId);
        if (read.outcome !== 'running') {
          setRun(read);
          setSaid(`Run finished: ${read.outcome}.`);
          setBusy(false);
          props.onDone();
          return;
        }
        await new Promise(resolve => setTimeout(resolve, EVERY_MS));
      }
      setSaid(
        'Still running: its result is on the Drift page once it is over.',
      );
    } catch (e) {
      setSaid(undefined);
      setFailed(errorText(e));
    }
    setBusy(false);
  };

  return (
    <>
      <Text as="p">
        The scheduled read does this by itself. Run now reads the groups, Looker
        and the directory, retries the approved requests, serves the waiting
        list and, unless switched off, takes back the seats of the accounts gone
        from the directory.
      </Text>
      <Flex>
        <Button isPending={busy} onPress={start}>
          Run now
        </Button>
      </Flex>
      <div role="status">
        {said && <Alert status="info" icon title={said} />}
      </div>
      {run && <RunResult run={run} context={props.context} />}
      {failed && (
        <Alert
          role="alert"
          status="danger"
          icon
          title={`${failed.message} (${failed.code})`}
        />
      )}
    </>
  );
}
