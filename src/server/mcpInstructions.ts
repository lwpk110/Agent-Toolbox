export const TOOLBOX_MCP_INSTRUCTIONS = [
  'Agent-Toolbox is your unified MCP gateway, dynamic Dual-Layer Skill runtime, and Cross-Agent Knowledge/Memory hub.',
  'To keep context lean, only core meta-tools and Pinned tools are shown in tools/list by default.',
  'Workflow:',
  '1. Call toolbox__discover_capabilities({ query }) to find Lazy MCP tools or Standby Skills.',
  '2. Call toolbox__inspect_schema({ toolName }) to view full parameters before calling a Lazy tool.',
  '3. Call toolbox__call_tool({ toolName, arguments }) to invoke any Lazy tool or mounted Skill tool (works even if your client does not reload tools/list dynamically).',
  '4. Call toolbox__load_skill({ skillId }) to mount SKILL.md SOP + tools, toolbox__read_skill_file to read L3 references/scripts, and toolbox__remember to share cross-agent engineering memory.',
].join('\n');
