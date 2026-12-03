# Tool library

[`tools.json`](./tools.json) is the tool library both apps share. [`tool-library.js`](./tool-library.js) (`ToolLibrary`) loads it, checks every tool, and answers the lookups the parameter forms make.

## tools.json

```json
{
	"meta": { "kind": "toolLibrary" },
	"tools": [
		{
			"id": "em_0.1mm_flat",
			"type": "flat",
			"geometry": { "diameter": 0.1, "flutes": 2, "cuttingLength": 2.0, "shankDiameter": 3.175, "totalLength": 38 },
			"cutting": { "feedRate": 100, "plungeRate": 30, "spindleSpeed": 15000, "maxDepthPerPass": 0.03, "stepOver": 50 },
			"operations": ["isolation", "clearing", "profile", "pocket"]
		}
	]
}
```

* `version` is the schema version, `major.minor`. A library of another major version is refused; a minor version only adds optional fields.
* `tools` lists the tools in the order the pickers show them.
* `meta.kind` is read only when the file is added as a custom library.

The `_schema` block at the top of the file is the reference for every field, and `ToolLibrary.validateTool` enforces it.

| Field | |
|---|---|
| `id` | Unique, and never changed once shipped: profiles (`defaultTool`) and saved operations refer to tools by id. |
| `type` | `flat`, `ball`, `bull`, `corn`, `drill`, `vbit` or `taperedBall`. Decides the required geometry and the generated name. |
| `name` | Optional. Shown as written, in every language. Without it the name is generated from the type and geometry, in the interface language. |
| `geometry` | Millimetres and degrees. Always `diameter`, the widest cutting diameter. `bull` adds `cornerRadius`; `vbit` adds `tipDiameter` and `angle` (included); `taperedBall` adds `tipDiameter` and `halfAngle` (per side). Optional: `effectiveDiameter` (the width a tapered bit cuts at engraving depth, `tipDiameter` when absent), `flutes`, `pointAngle`, `cuttingLength`, `shankDiameter`, `totalLength`, and the pair `holderDiameter` + `holderStickout`, which also needs `shankDiameter` and `cuttingLength`. |
| `cutting` | Required: `feedRate` and `plungeRate` (mm/min), `spindleSpeed` (RPM). Optional: `maxDepthPerPass` (mm), `stepOver` (%), `peckDepth` (mm), `spindleDwell` (s). |
| `operations` | The operation types whose tool list includes this tool. |
| `toolNumber` | Optional changer slot (the T word): a positive integer, unique in the library. Operations that pick the tool take it. |

The built-in library must pass completely: one tool that fails stops startup, with the reason in the console.

## How the apps use it

* A tool picker lists the tools whose `operations` include that operation type. The default is the profile's `defaultTool` for the type, else the first tool listed.
* Choosing a tool seeds the operation's tool diameter (the effective width for isolation, clearing and engrave), the V-bit tip and angle, and the feeds and speeds from `cutting`.
* The tool number written to G-code is the one set on the operation or on its drill-table row. Picking a tool that has a `toolNumber` fills it in, and saving the library in the Tool Manager updates the operations and drill rows that use a numbered tool. A tool without one leaves the operation's number as it is.
* With comments on, the G-code header carries a tool table: every T number the program calls, with the tool's name and diameter, and a warning line when one number is carried by two different tools.

## Tool Manager

**Actions > Tool Library…** in either app opens the Tool Manager, the in-app editor for this library.

* Add, duplicate, edit and delete tools: type, geometry, feeds and speeds, tool number. An existing tool keeps its id, because saved operations refer to it; a tool added in the session can still be renamed.
* Each operation of the app is marked for the selected tool by [`tool-compat.js`](./tool-compat.js) (`ToolCompat`): ✓ suits, ⚠ works with a caveat (a tapered bit clearing copper, a cutter wider than isolation wants), ✗ the tool type cannot do it. A ✗ operation cannot be newly checked. **Check All Suitable** lists the tool for every ✓ operation of the app and nothing else of it; the other app's choices stay.
* **Library check** lists every listed tool that does not fully suit its operation, operations no tool is listed for, and tools that fail validation or reuse an id or tool number. A tool that fails validation blocks saving.
* **Save Library** stores the library as the custom tool library below, so it is checked, kept and restored the same way. **Reset to Built-in** removes it. **Export JSON** saves it as a file to copy to another browser or machine.

## Custom libraries

A user can replace the library by dropping a JSON file onto either app ([`core/CUSTOM.md`](../core/CUSTOM.md)). Copy `tools.json` and edit `tools`.

* The file replaces the built-in library completely. List a tool for every operation you use, and keep the ids your saved work refers to.
* Each tool is checked like a built-in one. A tool that fails is left out and named in the report with its reason. A file with no valid tool is refused, and the current library stays.
* It is stored as `cam-custom:toolLibrary:library` and restored on every start.
* Operations already set up keep their values. If an operation's tool is not in the new library, pick a tool again before generating.

## Build

`build.js` embeds `tools.json` into `tool-library.js` as `EMBEDDED_TOOLS`, without the `_` keys, and leaves the JSON out of `dist/`. In source the module fetches it.