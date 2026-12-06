export interface RuleResult {
  id: string;
  label: string;
  met: boolean;
}

export const PASSWORD_RULES_MESSAGE =
  "Password must be at least 12 characters and contain uppercase and lowercase letters, a number, and a special character. It must not contain your username.";

const COMMON_STEMS = new Set([
  "password", "passw0rd", "qwerty", "qwertyuiop", "welcome", "admin", "administrator",
  "letmein", "iloveyou", "monkey", "dragon", "football", "baseball", "abc",
  "changeme", "secret", "login", "siem", "analyst", "master", "sunshine",
]);

export function evaluatePassword(password: string, username?: string, email?: string) {
  const results: RuleResult[] = [
    {
      id: "length",
      label: "At least 12 characters",
      met: password.length >= 12,
    },
    {
      id: "upper",
      label: "One uppercase letter (A-Z)",
      met: /[A-Z]/.test(password),
    },
    {
      id: "lower",
      label: "One lowercase letter (a-z)",
      met: /[a-z]/.test(password),
    },
    {
      id: "digit",
      label: "One number (0-9)",
      met: /\d/.test(password),
    },
    {
      id: "special",
      label: "One special character (for example ! @ # $)",
      met: /[^A-Za-z0-9]/.test(password),
    },
  ];

  if (username !== undefined) {
    const name = username.trim().toLowerCase();
    const containsName =
      name.length >= 3 && password.toLowerCase().includes(name);

    results.push({
      id: "username",
      label: "Does not contain your username",
      met: password.length > 0 && !containsName,
    });
  }

  if (email !== undefined) {
    const emailName = email.trim().split("@")[0].toLowerCase();
    const stem = password.toLowerCase().replace(/[^a-z0-9]/g, "").replace(/\d+$/, "");
    results.push(
      { id: "max-length", label: "At most 128 characters", met: password.length > 0 && [...password].length <= 128 },
      { id: "email", label: "Does not contain the name before @ in your email",
        met: password.length > 0 && (emailName.length < 3 || !password.toLowerCase().includes(emailName)) },
      { id: "common", label: "Avoid common passwords", met: stem.length > 0 && !COMMON_STEMS.has(stem) },
    );
  }

  return {
    results,
    allMet: results.every((rule) => rule.met),
  };
}
