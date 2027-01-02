'use client';

import { useSearchParams } from 'next/navigation';
import { signIn } from 'next-auth/react';
import { Alert, Button, Center, Stack, Title, Text, Paper } from '@mantine/core';
import { IconAlertCircle, IconLock } from '@tabler/icons-react';
import { Suspense } from 'react';

function LoginPageContent() {
  const params = useSearchParams();
  const reason = params.get('reason');

  return (
    <Center style={{ minHeight: '100vh' }}>
      <Paper shadow="sm" p="xl" radius="md" withBorder style={{ width: 400 }}>
        <Stack align="center" gap="lg">
          <IconLock size={48} stroke={1.5} />
          <Title order={2}>DecisionBox</Title>
          {reason === 'session_expired' ? (
            <Alert
              icon={<IconAlertCircle size={16} />}
              color="yellow"
              variant="light"
              w="100%"
            >
              Your session expired. Please sign in again to continue.
            </Alert>
          ) : (
            <Text c="dimmed" ta="center">
              Sign in to access the data discovery platform.
            </Text>
          )}
          <Button
            fullWidth
            size="lg"
            onClick={() => signIn('oidc', { callbackUrl: '/' })}
          >
            Sign in with SSO
          </Button>
        </Stack>
      </Paper>
    </Center>
  );
}

export default function LoginPage() {
  return (
    <Suspense fallback={null}>
      <LoginPageContent />
    </Suspense>
  );
}
