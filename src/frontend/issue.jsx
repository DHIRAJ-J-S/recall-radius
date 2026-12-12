import ForgeReconciler, { Inline, SectionMessage, Spinner, Stack, Text } from '@forge/react';
import React, { useCallback, useEffect, useState } from 'react';
import { DeviceTable, Progress, RecallClass, call } from './shared.jsx';

function IssuePanel() {
  const [recall, setRecall] = useState(undefined);
  const [error, setError] = useState('');
  const load = useCallback(() => call('issueCase').then(setRecall), []);
  useEffect(() => {
    load().catch((problem) => setError(problem.message));
  }, [load]);

  if (error) return <SectionMessage appearance="error"><Text>{error}</Text></SectionMessage>;
  if (recall === undefined) return <Spinner label="Loading recall" />;
  if (recall === null) return <Text>This work item is not linked to a recall. Open recalls from the RecallRadius page of this project.</Text>;
  return (
    <Stack space="space.150">
      <Inline space="space.100" alignBlock="center" shouldWrap>
        <RecallClass value={recall.classification} />
        <Text>{`Recall ${recall.event}, ${recall.firm}`}</Text>
      </Inline>
      <Progress progress={recall.progress} />
      {recall.progress.status === 'closed' && <Text>This recall is closed. Reopen it on the RecallRadius page to change an outcome.</Text>}
      <DeviceTable compact event={recall.event} units={recall.units} canWork={recall.canWork && recall.progress.status !== 'closed'} onSaved={load} />
    </Stack>
  );
}

ForgeReconciler.render(<React.StrictMode><IssuePanel /></React.StrictMode>);
