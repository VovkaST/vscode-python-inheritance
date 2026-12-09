/**
 * Выполняет все задачи с ограничением параллелизма. Дробный `limit` округляется вверх.
 * `progressCb` вызывается после успешной задачи и получает число завершённых задач.
 * После завершения всех задач выбрасывает первую ошибку задачи или `progressCb`.
 * Недопустимый `limit` вызывает `RangeError`.
 */
export async function limitConcurrency(
  tasks: (() => Promise<void>)[],
  limit: number,
  progressCb?: (count: number) => void
): Promise<void> {
  if (!Number.isFinite(limit) || limit <= 0) throw new RangeError('Concurrency limit must be a positive finite number');
  let index = 0;
  let completed = 0;
  let failed = false;
  let failure: unknown;

  /** Последовательно забирает задачи из общей очереди до её исчерпания. */
  const worker = async () => {
    while (index < tasks.length) {
      const task = tasks[index++];
      try {
        await task();
      } catch (error) {
        if (!failed) { failed = true; failure = error; }
        completed++;
        continue;
      }
      completed++;
      try {
        progressCb?.(completed);
      } catch (error) {
        if (!failed) { failed = true; failure = error; }
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(Math.ceil(limit), tasks.length) }, () => worker()));
  if (failed) throw failure;
}
