import { useState, type InputHTMLAttributes } from "react";
import { bareBase, controlBase, controlError, cx } from "./styles";

type Props = InputHTMLAttributes<HTMLInputElement> & { invalid?: boolean; bare?: boolean };

export function Input({ invalid, bare, className, ...rest }: Props) {
  const [numberIsEmpty, setNumberIsEmpty] = useState(false);
  const isNumber = rest.type === "number";
  const onChange = rest.onChange;
  const onBlur = rest.onBlur;
  return <input aria-invalid={invalid || undefined}
    className={cx(bare ? bareBase : controlBase, invalid && controlError, className)}
    {...rest}
    value={isNumber && numberIsEmpty ? "" : rest.value}
    onChange={e => {
      if (isNumber) setNumberIsEmpty(e.currentTarget.value === "");
      onChange?.(e);
    }}
    onBlur={e => {
      if (isNumber && numberIsEmpty) setNumberIsEmpty(false);
      onBlur?.(e);
    }} />;
}
