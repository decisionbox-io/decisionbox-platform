import { redirect } from 'next/navigation';

// The top-level /finetuning route lands on Datasets — it's the
// chronologically first concept in the workflow (datasets are
// snapshotted, jobs train on them, models result from jobs).
export default function FineTuningRootPage() {
  redirect('/finetuning/datasets');
}
