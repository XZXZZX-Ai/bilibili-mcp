export default {
  test: {
    include: ["tests/**/*.test.ts"],
    exclude: ["node_modules/**", "dist/**", ".agents/**", ".scratch/**"],
  },
};
