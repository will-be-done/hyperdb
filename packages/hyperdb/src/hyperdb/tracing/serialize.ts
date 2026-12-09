import type { TraceError } from "../core/tracer";

export type SerializedValue = {
  text: string;
  value: unknown;
};

export const summarizeError = (error: unknown): TraceError => {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      stack: error.stack,
    };
  }

  return {
    message: typeof error === "string" ? error : safeSerialize(error).text,
  };
};

export const safeSerialize = (value: unknown): SerializedValue => {
  const seen = new WeakSet<object>();

  try {
    const json = JSON.stringify(
      value,
      (_key, currentValue: unknown) => {
        if (typeof currentValue === "bigint") {
          return `${currentValue.toString()}n`;
        }

        if (typeof currentValue === "function") {
          return `[Function ${(currentValue as { name?: string }).name || "anonymous"}]`;
        }

        if (typeof currentValue === "symbol") {
          return String(currentValue);
        }

        if (typeof currentValue === "object" && currentValue !== null) {
          if (seen.has(currentValue)) {
            return "[Circular]";
          }
          seen.add(currentValue);
        }

        return currentValue;
      },
      2,
    );

    return { text: json ?? String(value), value };
  } catch (error) {
    return {
      text: `[Unserializable: ${summarizeError(error).message}]`,
      value,
    };
  }
};
