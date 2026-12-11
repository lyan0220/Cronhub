// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import ScheduleEditor from "../src/client/pages/Jobs/ScheduleEditor";
import type { Schedule } from "../src/client/types";

type PendingFetch = {
  resolve: (response: Response) => void;
  reject: (error: Error) => void;
};

function deferredFetch() {
  const pending: PendingFetch[] = [];
  const fetchMock = vi.fn(
    () =>
      new Promise<Response>((resolve, reject) => {
        pending.push({ resolve, reject });
      }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return pending;
}

function editorProps(expr: string, onError = vi.fn()) {
  return {
    value: { type: "cron", expr } as Schedule,
    onChange: vi.fn(),
    timezone: "UTC",
    onTimezoneChange: vi.fn(),
    onError,
  };
}

async function advancePreviewDebounce() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(400);
  });
}

function responseWithTimes(times: number[]) {
  return Response.json({ ok: true, data: { times } });
}

describe("ScheduleEditor preview races", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("does not let an older successful preview replace the latest rule result", async () => {
    vi.useFakeTimers();
    const pending = deferredFetch();
    const { rerender } = render(<ScheduleEditor {...editorProps("0 1 * * *")} />);

    await advancePreviewDebounce();
    rerender(<ScheduleEditor {...editorProps("0 2 * * *")} />);
    await advancePreviewDebounce();

    await act(async () => {
      pending[1].resolve(responseWithTimes([1, 2, 3]));
    });
    expect(screen.getAllByRole("listitem")).toHaveLength(3);

    await act(async () => {
      pending[0].resolve(responseWithTimes([4]));
    });
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
  });

  it("ignores an older preview error after the latest rule succeeds", async () => {
    vi.useFakeTimers();
    const pending = deferredFetch();
    const onError = vi.fn();
    const { rerender } = render(<ScheduleEditor {...editorProps("0 1 * * *", onError)} />);

    await advancePreviewDebounce();
    rerender(<ScheduleEditor {...editorProps("0 2 * * *", onError)} />);
    await advancePreviewDebounce();

    await act(async () => {
      pending[1].resolve(responseWithTimes([1, 2]));
    });
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    expect(onError).toHaveBeenCalledWith(null);

    await act(async () => {
      pending[0].reject(new Error("stale request failed"));
    });
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(onError).toHaveBeenLastCalledWith(null);
  });
});
