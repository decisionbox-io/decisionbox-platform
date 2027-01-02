'use client';

import { Group, Tabs, Button } from '@mantine/core';
import { IconPlus } from '@tabler/icons-react';
import { usePathname, useRouter } from 'next/navigation';

// FineTuningTabs is the section-level navigation that appears at the
// top of every fine-tuning page. The active tab is derived from the
// current pathname so a deep-link (e.g. /finetuning/jobs/{id}) still
// highlights the Jobs tab.
//
// + New job is the wizard entry; surfaced here so it's reachable from
// any of the three list/detail pages without breadcrumb navigation.
export function FineTuningTabs() {
  const pathname = usePathname() ?? '';
  const router = useRouter();

  let active: string = 'datasets';
  if (pathname.startsWith('/finetuning/jobs')) active = 'jobs';
  else if (pathname.startsWith('/finetuning/models')) active = 'models';
  else if (pathname.startsWith('/finetuning/new')) active = 'new';
  else if (pathname.startsWith('/finetuning/datasets')) active = 'datasets';

  return (
    <Group justify="space-between" align="center" mb="md">
      <Tabs
        value={active}
        onChange={(v) => {
          if (!v) return;
          router.push(`/finetuning/${v === 'new' ? 'new' : v}`);
        }}
        variant="outline"
      >
        <Tabs.List>
          <Tabs.Tab value="datasets">Datasets</Tabs.Tab>
          <Tabs.Tab value="jobs">Jobs</Tabs.Tab>
          <Tabs.Tab value="models">Models</Tabs.Tab>
        </Tabs.List>
      </Tabs>
      <Button
        leftSection={<IconPlus size={14} />}
        size="sm"
        onClick={() => router.push('/finetuning/new')}
        data-testid="new-job-button"
      >
        New fine-tuning job
      </Button>
    </Group>
  );
}
