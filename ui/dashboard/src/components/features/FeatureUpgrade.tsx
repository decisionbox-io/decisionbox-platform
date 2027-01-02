'use client';

// FeatureUpgrade is the dynamic "this feature isn't on your plan" panel. It is
// driven entirely by the feature registry (features.ts) plus the deployment's
// capability state (mode + CTA target), so it works for ANY gated feature —
// both as a standalone /features/{key} page and inline as a gated page's
// not-entitled fallback. It never dead-ends: a plan without the feature gets a
// summary, a preview, and a mode-appropriate upgrade path instead of a raw 404.

import { useState } from 'react';
import { useParams } from 'next/navigation';
import Link from 'next/link';
import {
  Alert,
  Anchor,
  Badge,
  Button,
  Card,
  Group,
  List,
  Stack,
  Text,
  ThemeIcon,
  Title,
} from '@mantine/core';
import { IconArrowLeft, IconExternalLink, IconLock, IconMail } from '@tabler/icons-react';
import { useCapabilities } from '@/components/providers/CapabilitiesProvider';
import { getFeature } from '@/lib/features';

export interface FeatureUpgradeProps {
  featureKey: string;
}

export default function FeatureUpgrade({ featureKey }: FeatureUpgradeProps) {
  const { mode, upgradeUrl, contactUrl } = useCapabilities();
  const params = useParams<{ id?: string }>();
  const projectId = params?.id;
  const feature = getFeature(featureKey);

  if (!feature) {
    return (
      <Alert color="gray" icon={<IconLock size={16} />} title="Unknown feature">
        No feature is registered under “{featureKey}”.
      </Alert>
    );
  }

  const Icon = feature.icon;
  // Cloud upgrades mean a higher-tier deployment (migration lands later — for
  // now the CTA links out to the portal). On-prem upgrades are a sales
  // conversation.
  const cta =
    mode === 'cloud'
      ? { label: 'Create a new deployment', href: upgradeUrl, external: true, icon: <IconExternalLink size={16} /> }
      : { label: 'Contact us to upgrade', href: contactUrl, external: true, icon: <IconMail size={16} /> };

  return (
    <Stack gap="lg" maw={880}>
      <Group gap="sm" align="center">
        <ThemeIcon size={40} radius="md" variant="light" color="gray">
          <Icon size={22} />
        </ThemeIcon>
        <div>
          <Group gap="xs" align="center">
            <Title order={2} style={{ margin: 0 }}>
              {feature.label}
            </Title>
            <Badge color="gray" variant="light" leftSection={<IconLock size={12} />}>
              Not on your plan
            </Badge>
          </Group>
          <Text c="dimmed" size="sm">
            {feature.tagline}
          </Text>
        </div>
      </Group>

      {/* key by feature so the img-error `failed` state resets on a
          client-side navigation to a different feature's upgrade page. */}
      <FeaturePreview key={feature.key} featureKey={feature.key} label={feature.label} />

      <Text>{feature.description}</Text>

      <Card withBorder padding="md" radius="md">
        <Text fw={600} mb="xs">
          What you get
        </Text>
        <List spacing="xs" size="sm">
          {feature.bullets.map((b) => (
            <List.Item key={b}>{b}</List.Item>
          ))}
        </List>
      </Card>

      <Group gap="sm">
        <Button
          component="a"
          href={cta.href}
          target={cta.external ? '_blank' : undefined}
          rel={cta.external ? 'noopener noreferrer' : undefined}
          rightSection={cta.icon}
        >
          {cta.label}
        </Button>
      </Group>

      {feature.projectScoped && projectId && (
        <Anchor component={Link} href={`/projects/${projectId}`} size="sm" c="dimmed">
          <Group gap={4} align="center">
            <IconArrowLeft size={14} /> Back to project
          </Group>
        </Anchor>
      )}
    </Stack>
  );
}

// FeaturePreview renders a screenshot from the public asset convention
// (/feature-previews/{key}.png) and gracefully degrades to a styled placeholder
// until design supplies the asset — so the page is never broken by a missing
// image.
function FeaturePreview({ featureKey, label }: { featureKey: string; label: string }) {
  const [failed, setFailed] = useState(false);
  const src = `/feature-previews/${featureKey}.png`;

  if (failed) {
    return (
      <Card
        withBorder
        radius="md"
        padding="xl"
        style={{
          background: 'var(--db-bg-muted)',
          borderStyle: 'dashed',
          textAlign: 'center',
        }}
      >
        <Text c="dimmed" size="sm">
          Preview of {label}
        </Text>
      </Card>
    );
  }

  // The screenshot's own canvas is the page background, so dropping it straight
  // onto the page makes it blend in and stop reading as a screenshot. Sit it on
  // a white plate with padding and a soft shadow — the plate separates it from
  // the page above and from the white cards inside the shot below. Inset a
  // little so it reads as a framed artefact rather than more page furniture.
  return (
    <div
      style={{
        background: 'var(--db-bg-white)',
        padding: 12,
        borderRadius: 14,
        border: '1px solid var(--db-border-default)',
        boxShadow: '0 6px 20px rgba(0, 0, 0, 0.08)',
        width: '90%',
        marginLeft: '5%',
        marginTop: '2%',
        marginBottom: '3%',
      }}
    >
      {/* A static marketing asset with a runtime onError fallback; next/image
          can't express the degrade-to-placeholder behaviour without a layout jump. */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={src}
        alt={`${label} preview`}
        onError={() => setFailed(true)}
        style={{
          width: '100%',
          borderRadius: 8,
          border: '1px solid var(--db-border-default)',
          display: 'block',
        }}
      />
    </div>
  );
}
