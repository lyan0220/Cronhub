// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Input } from "../src/client/ui/Input";

afterEach(cleanup);

function ControlledNumberInput({ onBlur }: { onBlur: () => void }) {
  const [value, setValue] = useState(0);
  return (
    <Input
      aria-label="count"
      type="number"
      value={value}
      onChange={(event) => setValue(Number(event.currentTarget.value))}
      onBlur={onBlur}
    />
  );
}

describe("Input number editing", () => {
  it("keeps an emptied controlled value blank until blur, then restores its numeric value", () => {
    const onBlur = vi.fn();
    render(<ControlledNumberInput onBlur={onBlur} />);
    const input = screen.getByRole("spinbutton", { name: "count" }) as HTMLInputElement;

    expect(input.value).toBe("0");

    fireEvent.change(input, { target: { value: "" } });
    expect(input.value).toBe("");

    fireEvent.blur(input);
    expect(input.value).toBe("0");
    expect(onBlur).toHaveBeenCalledOnce();
  });

  it("accepts keyboard input after clearing without prefixing the previous zero", async () => {
    const user = userEvent.setup();
    render(<ControlledNumberInput onBlur={vi.fn()} />);
    const input = screen.getByRole("spinbutton", { name: "count" }) as HTMLInputElement;

    await user.clear(input);
    await user.type(input, "1");

    expect(input.value).toBe("1");
  });
});
