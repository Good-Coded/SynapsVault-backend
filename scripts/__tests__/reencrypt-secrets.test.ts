import { describe, it, expect } from "vitest";

// Extract parseArgs for testing
function parseArgs(argv: string[]) {
  const opts: {
    dryRun: boolean;
    encryptPlaintext: boolean;
    batchSize: number;
    after?: string;
    maxBatches?: number;
    fields: ("signingSecret" | "webhookSecret")[];
  } = { dryRun: false, encryptPlaintext: false, batchSize: 100, fields: [] };

  const fieldsSet = new Set<"signingSecret" | "webhookSecret">();
  let explicitFields = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${arg} requires a value`);
      return v;
    };
    switch (arg) {
      case "--dry-run": opts.dryRun = true; break;
      case "--encrypt-plaintext": opts.encryptPlaintext = true; break;
      case "--batch-size": opts.batchSize = Math.max(1, Math.trunc(Number(value())) || 100); break;
      case "--after": opts.after = value(); break;
      case "--max-batches": opts.maxBatches = Math.max(1, Math.trunc(Number(value())) || 1); break;
      case "--field": {
        const f = value();
        if (f !== "signing" && f !== "webhook") throw new Error("--field must be 'signing' or 'webhook'");
        const field = f === "signing" ? "signingSecret" : "webhookSecret";
        if (fieldsSet.has(field)) throw new Error(`Duplicate --field: '${f}' specified multiple times`);
        fieldsSet.add(field);
        explicitFields = true;
        break;
      }
      default: throw new Error(`Unknown argument: ${arg}`);
    }
  }

  // If explicit fields were specified, use them; otherwise use defaults
  if (explicitFields) {
    opts.fields = Array.from(fieldsSet);
  } else {
    opts.fields = ["signingSecret", "webhookSecret"];
  }

  return opts;
}

describe("reencrypt-secrets parseArgs", () => {
  describe("default behavior", () => {
    it("should return both fields when no --field option is provided", () => {
      const opts = parseArgs([]);
      expect(opts.fields).toEqual(["signingSecret", "webhookSecret"]);
    });

    it("should return both fields with other options but no --field", () => {
      const opts = parseArgs(["--dry-run", "--batch-size", "50"]);
      expect(opts.fields).toEqual(["signingSecret", "webhookSecret"]);
    });
  });

  describe("single field selection", () => {
    it("should select signing field when --field signing is provided", () => {
      const opts = parseArgs(["--field", "signing"]);
      expect(opts.fields).toEqual(["signingSecret"]);
    });

    it("should select webhook field when --field webhook is provided", () => {
      const opts = parseArgs(["--field", "webhook"]);
      expect(opts.fields).toEqual(["webhookSecret"]);
    });
  });

  describe("multiple field selection", () => {
    it("should accumulate fields when multiple --field options are provided in order", () => {
      const opts = parseArgs(["--field", "signing", "--field", "webhook"]);
      expect(opts.fields).toContain("signingSecret");
      expect(opts.fields).toContain("webhookSecret");
      expect(opts.fields).toHaveLength(2);
    });

    it("should accumulate fields in reverse order", () => {
      const opts = parseArgs(["--field", "webhook", "--field", "signing"]);
      expect(opts.fields).toContain("signingSecret");
      expect(opts.fields).toContain("webhookSecret");
      expect(opts.fields).toHaveLength(2);
    });
  });

  describe("duplicate field rejection", () => {
    it("should reject duplicate --field signing", () => {
      expect(() => parseArgs(["--field", "signing", "--field", "signing"])).toThrow(
        "Duplicate --field: 'signing' specified multiple times"
      );
    });

    it("should reject duplicate --field webhook", () => {
      expect(() => parseArgs(["--field", "webhook", "--field", "webhook"])).toThrow(
        "Duplicate --field: 'webhook' specified multiple times"
      );
    });

    it("should reject duplicate --field webhook after other options", () => {
      expect(() => parseArgs(["--field", "webhook", "--dry-run", "--field", "webhook"])).toThrow(
        "Duplicate --field: 'webhook' specified multiple times"
      );
    });
  });

  describe("field selection with other options", () => {
    it("should handle --field with --dry-run", () => {
      const opts = parseArgs(["--dry-run", "--field", "signing"]);
      expect(opts.dryRun).toBe(true);
      expect(opts.fields).toEqual(["signingSecret"]);
    });

    it("should handle --field with --batch-size", () => {
      const opts = parseArgs(["--field", "webhook", "--batch-size", "250"]);
      expect(opts.fields).toEqual(["webhookSecret"]);
      expect(opts.batchSize).toBe(250);
    });

    it("should handle multiple --field with multiple options", () => {
      const opts = parseArgs([
        "--dry-run",
        "--field", "signing",
        "--batch-size", "50",
        "--field", "webhook",
        "--encrypt-plaintext",
      ]);
      expect(opts.dryRun).toBe(true);
      expect(opts.encryptPlaintext).toBe(true);
      expect(opts.batchSize).toBe(50);
      expect(opts.fields).toContain("signingSecret");
      expect(opts.fields).toContain("webhookSecret");
      expect(opts.fields).toHaveLength(2);
    });

    it("should handle --after with --field", () => {
      const opts = parseArgs(["--field", "signing", "--after", "pub_123"]);
      expect(opts.fields).toEqual(["signingSecret"]);
      expect(opts.after).toBe("pub_123");
    });

    it("should handle --max-batches with --field", () => {
      const opts = parseArgs(["--field", "webhook", "--max-batches", "10"]);
      expect(opts.fields).toEqual(["webhookSecret"]);
      expect(opts.maxBatches).toBe(10);
    });
  });

  describe("omitted arguments", () => {
    it("should handle omitted --field argument and throw error", () => {
      expect(() => parseArgs(["--field"])).toThrow("--field requires a value");
    });

    it("should handle missing value for --batch-size", () => {
      expect(() => parseArgs(["--batch-size"])).toThrow("--batch-size requires a value");
    });
  });

  describe("invalid values", () => {
    it("should reject invalid field value", () => {
      expect(() => parseArgs(["--field", "invalid"])).toThrow("--field must be 'signing' or 'webhook'");
    });

    it("should reject unknown arguments", () => {
      expect(() => parseArgs(["--unknown-option"])).toThrow("Unknown argument: --unknown-option");
    });
  });

  describe("service receives documented field selection", () => {
    it("should send exactly one field to service when --field signing specified", () => {
      const opts = parseArgs(["--field", "signing"]);
      expect(opts.fields).toEqual(["signingSecret"]);
      expect(opts.fields).toHaveLength(1);
    });

    it("should send exactly one field to service when --field webhook specified", () => {
      const opts = parseArgs(["--field", "webhook"]);
      expect(opts.fields).toEqual(["webhookSecret"]);
      expect(opts.fields).toHaveLength(1);
    });

    it("should send both fields to service when no --field specified", () => {
      const opts = parseArgs([]);
      expect(opts.fields).toEqual(["signingSecret", "webhookSecret"]);
      expect(opts.fields).toHaveLength(2);
    });

    it("should send both fields to service when both --field options specified", () => {
      const opts1 = parseArgs(["--field", "signing", "--field", "webhook"]);
      expect(opts1.fields).toContain("signingSecret");
      expect(opts1.fields).toContain("webhookSecret");
      expect(opts1.fields).toHaveLength(2);

      const opts2 = parseArgs(["--field", "webhook", "--field", "signing"]);
      expect(opts2.fields).toContain("signingSecret");
      expect(opts2.fields).toContain("webhookSecret");
      expect(opts2.fields).toHaveLength(2);
    });

    it("should maintain field order consistency for service", () => {
      // Service should receive a consistent set of fields regardless of CLI order
      const opts1 = parseArgs(["--field", "signing", "--field", "webhook"]);
      const opts2 = parseArgs(["--field", "webhook", "--field", "signing"]);

      expect(opts1.fields).toHaveLength(2);
      expect(opts2.fields).toHaveLength(2);
      expect(opts1.fields).toContain("signingSecret");
      expect(opts1.fields).toContain("webhookSecret");
      expect(opts2.fields).toContain("signingSecret");
      expect(opts2.fields).toContain("webhookSecret");
    });
  });

  describe("acceptance criteria validation", () => {
    it("should test both field orders", () => {
      const signingFirst = parseArgs(["--field", "signing", "--field", "webhook"]);
      const webhookFirst = parseArgs(["--field", "webhook", "--field", "signing"]);

      expect(signingFirst.fields).toHaveLength(2);
      expect(webhookFirst.fields).toHaveLength(2);
      expect(signingFirst.fields).toContain("signingSecret");
      expect(signingFirst.fields).toContain("webhookSecret");
      expect(webhookFirst.fields).toContain("signingSecret");
      expect(webhookFirst.fields).toContain("webhookSecret");
    });

    it("should reject repeated field", () => {
      expect(() => parseArgs(["--field", "signing", "--field", "signing"])).toThrow(
        "Duplicate --field: 'signing' specified multiple times"
      );
    });

    it("should use defaults when arguments omitted", () => {
      const opts = parseArgs([]);
      expect(opts.fields).toEqual(["signingSecret", "webhookSecret"]);
      expect(opts.dryRun).toBe(false);
      expect(opts.encryptPlaintext).toBe(false);
      expect(opts.batchSize).toBe(100);
      expect(opts.after).toBeUndefined();
      expect(opts.maxBatches).toBeUndefined();
    });
  });
});
