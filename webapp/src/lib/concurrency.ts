export const ATTACHMENT_TRANSFER_CONCURRENCY = 4;

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return [];
  const normalizedConcurrency = Number.isNaN(concurrency) ? 1 : Math.max(1, Math.floor(concurrency));
  const workerCount = Math.min(items.length, normalizedConcurrency);
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  let aborted = false;
  let firstError: unknown;

  async function runWorker(): Promise<void> {
    while (!aborted) {
      const currentIndex = nextIndex;
      if (currentIndex >= items.length) return;
      nextIndex += 1;
      try {
        results[currentIndex] = await worker(items[currentIndex], currentIndex);
      } catch (error) {
        if (!aborted) firstError = error;
        aborted = true;
      }
    }
  }

  // Finish outstanding transfers before a caller can retry the batch.
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  if (aborted) throw firstError;
  return results;
}

export interface ConcurrentUploadProgressState {
  activeName: string;
  percent: number | null;
}

export interface ConcurrentUploadProgressTracker {
  start: (jobIndex: number, fileName: string) => void;
  update: (jobIndex: number, percent: number | null) => void;
  finish: (jobIndex: number) => void;
  reset: () => void;
}

export function createConcurrentUploadProgressTracker(
  totalJobs: number,
  onChange: (state: ConcurrentUploadProgressState) => void
): ConcurrentUploadProgressTracker {
  const safeTotal = Math.max(0, Math.floor(totalJobs));
  const progressByJob = new Array<number>(safeTotal).fill(0);
  const activeNames = new Map<number, string>();
  let sum = 0;

  const formatActiveName = (): string => {
    const first = activeNames.values().next().value;
    if (!first) return '';
    if (activeNames.size <= 1) return first;
    return `${first} (+${activeNames.size - 1})`;
  };

  const emit = (): void => {
    if (safeTotal === 0) {
      onChange({ activeName: '', percent: null });
      return;
    }
    const percent = Math.max(0, Math.min(100, Math.round(sum / safeTotal)));
    onChange({ activeName: formatActiveName(), percent });
  };

  return {
    start(jobIndex: number, fileName: string) {
      if (jobIndex < 0 || jobIndex >= safeTotal) return;
      activeNames.set(jobIndex, fileName);
      emit();
    },
    update(jobIndex: number, percent: number | null) {
      if (jobIndex < 0 || jobIndex >= safeTotal) return;
      if (typeof percent !== 'number' || !Number.isFinite(percent)) return;
      const clamped = Math.max(0, Math.min(100, percent));
      if (clamped > progressByJob[jobIndex]) {
        sum += clamped - progressByJob[jobIndex];
        progressByJob[jobIndex] = clamped;
      }
      emit();
    },
    finish(jobIndex: number) {
      if (jobIndex < 0 || jobIndex >= safeTotal) return;
      sum += 100 - progressByJob[jobIndex];
      progressByJob[jobIndex] = 100;
      activeNames.delete(jobIndex);
      if (activeNames.size > 0) {
        emit();
      }
    },
    reset() {
      activeNames.clear();
      progressByJob.fill(0);
      sum = 0;
      onChange({ activeName: '', percent: null });
    },
  };
}
