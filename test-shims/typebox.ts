export const Type = {
  Object(properties: Record<string, unknown>) {
    return properties;
  },
  Optional(schema: unknown) {
    return schema;
  },
  Number(options?: Record<string, unknown>) {
    return options ?? {};
  },
  String(options?: Record<string, unknown>) {
    return options ?? {};
  },
};
