/* eslint-disable max-len */
import test from "ava";

import sinon from "sinon";
import esmock from "esmock";
import semver from "semver";
import Builder from "../../../../lib/lbt/bundle/Builder.js";
import {__localFunctions__} from "../../../../lib/lbt/bundle/Builder.js";
import ResourcePool from "../../../../lib/lbt/resources/ResourcePool.js";
import {makeStringLiteral as makeStringLiteralRef} from "../../../../lib/lbt/utils/stringUtils.js";

// Node.js itself tries to parse sourceMappingURLs in all JavaScript files. This is unwanted and might even lead to
// obscure errors when dynamically generating Data-URI soruceMappingURL values.
// Therefore use this constant to never write the actual string.
const SOURCE_MAPPING_URL = "//" + "# sourceMappingURL";

test.beforeEach(async (t) => {
	t.context.verboseLogStub = sinon.stub();
	t.context.warnLogStub = sinon.stub();
	t.context.errorLogStub = sinon.stub();
	const myLoggerInstance = {
		silly: sinon.stub(),
		verbose: t.context.verboseLogStub,
		warn: t.context.warnLogStub,
		error: t.context.errorLogStub,
	};

	t.context.BuilderWithStub = await esmock("../../../../lib/lbt/bundle/Builder", {
		"@ui5/logger": {
			getLogger: () => myLoggerInstance
		},
		"../../../../lib/lbt/bundle/Resolver": await esmock("../../../../lib/lbt/bundle/Resolver", {
			"@ui5/logger": {
				getLogger: () => myLoggerInstance
			}
		}),
	});
});

test.afterEach.always((t) => {
	sinon.restore();
});

test.serial("writePreloadModule: with invalid json content", async (t) => {
	const writeStub = sinon.stub();
	const {BuilderWithStub, verboseLogStub} = t.context;

	const invalidJsonContent = `{
	"a": 47,
	"b": {{include: asd}}
	}`;

	const builder = new BuilderWithStub({});
	builder.optimize = true;
	builder.outW = {
		write: writeStub
	};
	const invalidJsonResource = {
		string: function() {
			return this.buffer();
		},
		buffer: async () => {
			return invalidJsonContent;
		}
	};
	const result = await builder.writePreloadModule("invalid.json", undefined, invalidJsonResource);

	t.is(verboseLogStub.callCount, 2, "called 2 times");
	t.is(verboseLogStub.firstCall.args[0], "Skipping compression of module invalid.json.",
		"first verbose log argument 0 is correct");
	t.true(verboseLogStub.secondCall.args[0] instanceof SyntaxError, "second verbose log with SyntaxError");
	t.is(verboseLogStub.secondCall.args[0].code, "ERR_INVALID_JSON", "second verbose log error has ERR_INVALID_JSON code");
	t.regex(verboseLogStub.secondCall.args[0].message, /JSON/, "second verbose log about incorrect JSON");

	t.true(result, "result is true");
	t.is(writeStub.callCount, 1, "Writer is called once");
});

// --- writePreloadModule: branch coverage ---------------------------------------------------------
// writePreloadModule has one branch per module type. The tests below cover each branch, with a
// focus on how a leading UTF-8 BOM (U+FEFF) is handled: it is stripped from embedded-as-data content
// (html/json/xml/properties) but intentionally kept in the two JavaScript branches, where a leading
// U+FEFF is valid whitespace to the parser and stripping it would shift source-map offsets.
const BOM = "\uFEFF";

// Minimal outW stub that records every written chunk, so tests can assert on the full bundle output.
function createOutWStub() {
	const chunks = [];
	return {
		chunks,
		output: () => chunks.join(""),
		write: (str) => chunks.push(str),
		writeln: (str) => chunks.push(str + "\n"),
		ensureNewLine: () => {
			const last = chunks[chunks.length - 1];
			if (last !== undefined && !last.endsWith("\n")) {
				chunks.push("\n");
			}
		}
	};
}

test.serial("writePreloadModule: JS module is written verbatim (raw, not a string literal)", async (t) => {
	const {BuilderWithStub} = t.context;
	const jsContent = `sap.ui.define([], function() { return 42; });`;

	const builder = new BuilderWithStub({});
	builder.options = {};
	const outW = createOutWStub();
	builder.outW = outW;
	const jsResource = {
		buffer: async () => Buffer.from(jsContent, "utf8"),
		getPath: () => "my/app/Component.js"
	};
	// info == null => the module does not require top level scope => embedded as raw code
	const result = await builder.writePreloadModule("my/app/Component.js", null, jsResource);

	t.true(result, "result is true");
	t.is(outW.output(), `function(){\n${jsContent}\n}`, "JS is wrapped in a function and written verbatim");
});

test.serial("writePreloadModule: JS module keeps a leading BOM (U+FEFF is valid JS whitespace)", async (t) => {
	const {BuilderWithStub} = t.context;
	const jsContent = `var x = 1;`;

	const builder = new BuilderWithStub({});
	builder.options = {};
	const outW = createOutWStub();
	builder.outW = outW;
	const jsResource = {
		buffer: async () => Buffer.from(BOM + jsContent, "utf8"),
		getPath: () => "my/app/Component.js"
	};
	const result = await builder.writePreloadModule("my/app/Component.js", null, jsResource);

	t.true(result, "result is true");
	t.true(outW.output().includes(BOM), "the BOM is intentionally kept in the raw JS output");
	t.is(outW.output(), `function(){\n${BOM}${jsContent}\n}`, "BOM remains at the start of the module body");
});

test.serial("writePreloadModule: JS module removes a leading hashbang", async (t) => {
	const {BuilderWithStub} = t.context;

	const builder = new BuilderWithStub({});
	builder.options = {};
	const outW = createOutWStub();
	builder.outW = outW;
	const jsResource = {
		buffer: async () => Buffer.from(`#!/usr/bin/env node\nvar x = 1;`, "utf8"),
		getPath: () => "my/app/cli.js"
	};
	const result = await builder.writePreloadModule("my/app/cli.js", null, jsResource);

	t.true(result, "result is true");
	t.is(outW.output(), `function(){\n\nvar x = 1;\n}`, "the hashbang line is removed");
});

test.serial("writePreloadModule: JS module removes a hashbang that sits behind a BOM", async (t) => {
	const {BuilderWithStub} = t.context;

	const builder = new BuilderWithStub({});
	builder.options = {};
	const outW = createOutWStub();
	builder.outW = outW;
	const jsResource = {
		buffer: async () => Buffer.from(`${BOM}#!/usr/bin/env node\nvar x = 1;`, "utf8"),
		getPath: () => "my/app/cli.js"
	};
	const result = await builder.writePreloadModule("my/app/cli.js", null, jsResource);

	t.true(result, "result is true");
	// The hashbang after a BOM is an invalid HashbangComment, so "#!" must not survive into the
	// bundle; the BOM itself stays as (harmless) leading whitespace.
	t.false(outW.output().includes("#!"), "the hashbang is removed even though a BOM precedes it");
	t.is(outW.output(), `function(){\n${BOM}\nvar x = 1;\n}`, "hashbang removed, BOM kept");
});

test.serial("writePreloadModule: JS module requiring top level scope is embedded as a string literal", async (t) => {
	const {BuilderWithStub, warnLogStub} = t.context;
	const jsContent = `var x = 1;`;

	const builder = new BuilderWithStub({});
	builder.options = {};
	const outW = createOutWStub();
	builder.outW = outW;
	const jsResource = {
		buffer: async () => Buffer.from(jsContent, "utf8"),
		getPath: () => "my/app/legacy.js"
	};
	const result = await builder.writePreloadModule("my/app/legacy.js", {requiresTopLevelScope: true}, jsResource);

	t.true(result, "result is true");
	t.is(warnLogStub.callCount, 1, "a warning about top level scope is logged");
	t.is(outW.output(), `'${jsContent}'`, "the module is written as a string literal");
});

test.serial("writePreloadModule: string-literal JS module keeps a leading BOM", async (t) => {
	const {BuilderWithStub} = t.context;
	const jsContent = `var x = 1;`;

	const builder = new BuilderWithStub({});
	builder.options = {};
	const outW = createOutWStub();
	builder.outW = outW;
	const jsResource = {
		buffer: async () => Buffer.from(BOM + jsContent, "utf8"),
		getPath: () => "my/app/legacy.js"
	};
	const result = await builder.writePreloadModule("my/app/legacy.js", {requiresTopLevelScope: true}, jsResource);

	t.true(result, "result is true");
	// The BOM is whitespace inside the eval'd string, so it is intentionally kept.
	t.is(outW.output(), `'${BOM}${jsContent}'`, "BOM is kept inside the string literal");
});

test.serial("writePreloadModule: HTML module is embedded as a string literal", async (t) => {
	const writeStub = sinon.stub();
	const {BuilderWithStub} = t.context;
	const htmlContent = `<!DOCTYPE html><html></html>`;

	const builder = new BuilderWithStub({});
	builder.outW = {write: writeStub};
	const htmlResource = {
		buffer: async () => Buffer.from(htmlContent, "utf8")
	};
	const result = await builder.writePreloadModule("my/app/index.html", undefined, htmlResource);

	t.true(result, "result is true");
	t.is(writeStub.getCall(0).args[0], `'${htmlContent}'`, "HTML is written as a string literal");
});

test.serial("writePreloadModule: HTML saved with UTF-8 BOM has the BOM stripped", async (t) => {
	const writeStub = sinon.stub();
	const {BuilderWithStub} = t.context;
	const htmlContent = `<!DOCTYPE html><html></html>`;

	const builder = new BuilderWithStub({});
	builder.outW = {write: writeStub};
	const htmlResource = {
		buffer: async () => Buffer.from(BOM + htmlContent, "utf8")
	};
	const result = await builder.writePreloadModule("my/app/index.html", undefined, htmlResource);

	t.true(result, "result is true");
	const writtenLiteral = writeStub.getCall(0).args[0];
	t.false(writtenLiteral.includes(BOM), "the written literal does not contain a BOM character");
	t.is(writtenLiteral, `'${htmlContent}'`, "the literal starts directly with the HTML content");
});

test.serial("writePreloadModule: JSON module is written as-is without optimize", async (t) => {
	const writeStub = sinon.stub();
	const {BuilderWithStub} = t.context;
	const jsonContent = `{\n\t"a": 1\n}`;

	const builder = new BuilderWithStub({});
	builder.optimize = false;
	builder.outW = {write: writeStub};
	const jsonResource = {
		buffer: async () => Buffer.from(jsonContent, "utf8")
	};
	const result = await builder.writePreloadModule("my/app/data.json", undefined, jsonResource);

	t.true(result, "result is true");
	t.is(writeStub.getCall(0).args[0], makeStringLiteralRef(jsonContent),
		"JSON is written unchanged (not minified) when optimize is off");
});

test.serial("writePreloadModule: XML saved with UTF-8 BOM does not keep the BOM in the literal", async (t) => {
	const writeStub = sinon.stub();
	const {BuilderWithStub} = t.context;

	const xmlContent = `<mvc:View xmlns:mvc="sap.ui.core.mvc"></mvc:View>`;

	const builder = new BuilderWithStub({});
	builder.optimize = false;
	builder.outW = {
		write: writeStub
	};
	const xmlResource = {
		buffer: async () => Buffer.from(BOM + xmlContent, "utf8")
	};
	const result = await builder.writePreloadModule("my/app/view/App.view.xml", undefined, xmlResource);

	t.true(result, "result is true");
	t.is(writeStub.callCount, 1, "Writer is called once");
	const writtenLiteral = writeStub.getCall(0).args[0];
	t.false(writtenLiteral.includes(BOM), "the written literal does not contain a BOM character");
	t.is(writtenLiteral, `'${xmlContent}'`, "the literal starts directly with the XML content");
});

test.serial("writePreloadModule: XML with optimize is minified (BOM stripped before minifying)", async (t) => {
	const writeStub = sinon.stub();
	const {BuilderWithStub} = t.context;
	const xmlContent = `<mvc:View xmlns:mvc="sap.ui.core.mvc">\n\t<Button/>\n</mvc:View>`;

	const builder = new BuilderWithStub({});
	builder.optimize = true;
	builder.outW = {write: writeStub};
	const xmlResource = {
		buffer: async () => Buffer.from(BOM + xmlContent, "utf8")
	};
	const result = await builder.writePreloadModule("my/app/view/App.view.xml", undefined, xmlResource);

	t.true(result, "result is true");
	const writtenLiteral = writeStub.getCall(0).args[0];
	t.false(writtenLiteral.includes(BOM), "BOM is removed before minifying");
	t.notRegex(writtenLiteral, /\n\t/, "whitespace between tags is minified");
	t.true(writtenLiteral.startsWith(`'<mvc:View`), "literal starts directly with the XML content");
});

test.serial("writePreloadModule: XML with a <pre> tag is not minified even with optimize", async (t) => {
	const writeStub = sinon.stub();
	const {BuilderWithStub} = t.context;
	const xmlContent = `<View xmlns:html="http://www.w3.org/1999/xhtml"><html:pre>  keep  </html:pre></View>`;

	const builder = new BuilderWithStub({});
	builder.optimize = true;
	builder.outW = {write: writeStub};
	const xmlResource = {
		buffer: async () => Buffer.from(xmlContent, "utf8")
	};
	const result = await builder.writePreloadModule("my/app/view/App.view.xml", undefined, xmlResource);

	t.true(result, "result is true");
	t.is(writeStub.getCall(0).args[0], makeStringLiteralRef(xmlContent),
		"XML containing a <pre> tag is written unchanged to preserve whitespace");
});

test.serial("writePreloadModule: JSON saved with UTF-8 BOM is stripped before parsing/optimizing", async (t) => {
	const writeStub = sinon.stub();
	const {BuilderWithStub, verboseLogStub} = t.context;

	const jsonContent = `{\n\t"a": 1\n}`;

	const builder = new BuilderWithStub({});
	builder.optimize = true; // triggers JSON.parse, which itself rejects a leading BOM
	builder.outW = {
		write: writeStub
	};
	const jsonResource = {
		buffer: async () => Buffer.from(BOM + jsonContent, "utf8")
	};
	const result = await builder.writePreloadModule("my/app/data.json", undefined, jsonResource);

	t.true(result, "result is true");
	t.is(verboseLogStub.callCount, 0, "no parse error was logged (BOM did not break JSON.parse)");
	const writtenLiteral = writeStub.getCall(0).args[0];
	t.false(writtenLiteral.includes(BOM), "the written literal does not contain a BOM character");
	t.is(writtenLiteral, `'{"a":1}'`, "BOM removed and JSON minified");
});

test.serial("writePreloadModule: properties module is escaped (BOM stripped via escapePropertiesFile)", async (t) => {
	const writeStub = sinon.stub();
	const {BuilderWithStub} = t.context;

	const builder = new BuilderWithStub({});
	builder.outW = {write: writeStub};
	let content = BOM + "TITLE=Gr\u00FC\u00DFe";
	const propertiesResource = {
		getProject: () => ({getPropertiesFileSourceEncoding: () => "UTF-8"}),
		resource: {
			getBuffer: async () => Buffer.from(content, "utf8"),
			setString: (str) => {
				content = str;
			}
		},
		buffer: async () => Buffer.from(content, "utf8")
	};
	const result = await builder.writePreloadModule("my/app/i18n.properties", undefined, propertiesResource);

	t.true(result, "result is true");
	const writtenLiteral = writeStub.getCall(0).args[0];
	t.false(writtenLiteral.includes(BOM), "the BOM is stripped from the properties content");
	// makeStringLiteral escapes the backslashes of the already-escaped \u sequences, so each "\u"
	// becomes "\\u" in the final literal.
	t.is(writtenLiteral, `'TITLE=Gr\\\\u00fc\\\\u00dfe'`,
		"BOM removed and non-ascii characters escaped");
});

test.serial("writePreloadModule: unknown module type logs an error and writes nothing", async (t) => {
	const writeStub = sinon.stub();
	const {BuilderWithStub, errorLogStub} = t.context;

	const builder = new BuilderWithStub({});
	builder.outW = {write: writeStub};
	const resource = {
		buffer: async () => Buffer.from("some content", "utf8")
	};
	const result = await builder.writePreloadModule("my/app/unknown.txt", undefined, resource);

	t.true(result, "result is still true");
	t.is(writeStub.callCount, 0, "nothing is written for an unknown module type");
	t.is(errorLogStub.callCount, 1, "an error is logged");
	t.is(errorLogStub.getCall(0).args[0], "Don't know how to embed module my/app/unknown.txt",
		"the error names the module");
});

test("integration: createBundle with exposedGlobals", async (t) => {
	const pool = new ResourcePool();
	pool.addResource({
		name: "a.js",
		getPath: () => "a.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "function One(){return 1;}"
	});
	pool.addResource({
		name: "ui5loader.js",
		getPath: () => "ui5loader.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => ""
	});
	pool.addResource({
		name: "a.library",
		getPath: () => "a.library",
		string: function() {
			return this.buffer();
		},
		buffer: async () => `<?xml version="1.0" encoding="UTF-8" ?>
<library xmlns="http://www.sap.com/sap.ui.library.xsd" >
	<appData>
		<packaging xmlns="http://www.sap.com/ui5/buildext/packaging" version="2.0" >
			  <module-infos>
				<raw-module name="a.js"
					requiresTopLevelScope="false" />
			</module-infos>
		</packaging>
	</appData>
</library>`
	});

	const bundleDefinition = {
		name: `library-preload.js`,
		defaultFileTypes: [".js"],
		sections: [{
			mode: "preload",
			name: "preload-section",
			filters: ["a.js"]
		}, {
			mode: "require",
			filters: ["ui5loader.js"]
		}]
	};

	const builder = new Builder(pool);
	const oResult = await builder.createBundle(bundleDefinition, {numberOfParts: 1, decorateBootstrapModule: true});
	t.is(oResult.name, "library-preload.js");
	const expectedContent = `//@ui5-bundle library-preload.js
window["sap-ui-optimized"] = true;
sap.ui.require.preload({
	"a.js":function(){
function One(){return 1;}
this.One=One;
}
},"preload-section");
sap.ui.require(["ui5loader"]);
${SOURCE_MAPPING_URL}=library-preload.js.map
`;
	t.deepEqual(oResult.content, expectedContent, "Bundle " +
		"should contain:" +
		" preload part from a.js" +
		" require part from ui5loader.js");
	t.is(oResult.bundleInfo.name, "library-preload.js", "bundle info name is correct");
	t.deepEqual(oResult.bundleInfo.size, expectedContent.length, "bundle info size is correct");
	t.deepEqual(oResult.bundleInfo.subModules, ["a.js"],
		"bundle info subModules are correct");
});

test("integration: createBundle Bundle (ui5loader.js)", async (t) => {
	const pool = new ResourcePool();
	pool.addResource({
		name: "ui5loader.js",
		getPath: () => "ui5loader.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "(function(__global) {sap.ui.require = function(){};}(window));"
	});
	pool.addResource({
		name: "jquery.sap.global-dbg.js",
		getPath: () => "jquery.sap.global-dbg.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "sap.ui.define([], function(){return {};});"
	});
	pool.addResource({
		name: "myModule.js",
		getPath: () => "myModule.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "(function(){window.mine = {};}());"
	});

	const bundleDefinition = {
		name: `Component-preload.js`,
		defaultFileTypes: [".js"],
		sections: [{
			mode: "preload",
			name: "preload-section",
			filters: ["jquery.sap.global-dbg.js"]
		}, {
			declareRawModules: undefined,
			mode: "raw",
			filters: ["myModule.js"],
			sort: undefined
		}, {
			mode: "require",
			filters: ["ui5loader.js"]
		}]
	};

	const builder = new Builder(pool);
	const oResult = await builder.createBundle(bundleDefinition, {numberOfParts: 1, decorateBootstrapModule: true});
	t.is(oResult.name, "Component-preload.js");
	const expectedContent = `//@ui5-bundle Component-preload.js
window["sap-ui-optimized"] = true;
sap.ui.predefine("jquery.sap.global-dbg", [], function(){return {};});
//@ui5-bundle-raw-include myModule.js
(function(){window.mine = {};}());
sap.ui.require(["ui5loader"]);
${SOURCE_MAPPING_URL}=Component-preload.js.map
`;
	t.deepEqual(oResult.content, expectedContent, "Bundle should start with optimization and " +
		"should contain:" +
		" preload part from jquery.sap.global-dbg.js" +
		" raw part from myModule.js" +
		" require part from ui5loader.js");
	t.is(oResult.bundleInfo.name, "Component-preload.js", "bundle info name is correct");
	t.deepEqual(oResult.bundleInfo.size, expectedContent.length, "bundle info size is correct");
	t.deepEqual(oResult.bundleInfo.subModules, ["jquery.sap.global-dbg.js", "myModule.js"],
		"bundle info subModules are correct");
});

test("integration: createBundle Bundle, using predefine calls", async (t) => {
	const {BuilderWithStub, errorLogStub} = t.context;
	const pool = new ResourcePool();
	pool.addResource({
		name: "ui5loader.js",
		getPath: () => "ui5loader.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "(function(__global) {sap.ui.require = function(){};}(window));"
	});
	pool.addResource({
		name: "myModuleUsingGlobalScope.js",
		getPath: () => "myModuleUsingGlobalScope.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "var magic = {};"
	});
	pool.addResource({ // the pool must contain this to activate optimization markers
		name: "jquery.sap.global-dbg.js",
		getPath: () => "jquery.sap.global-dbg.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "sap.ui.define([], function(){return {};});"
	});
	pool.addResource({
		name: "jquery.sap.global.js",
		getPath: () => "jquery.sap.global.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "sap.ui.define([], function(){return {};});"
	});
	pool.addResource({
		name: "jquery.sap.pony1.js",
		getPath: () => "jquery.sap.pony1.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "sap.ui.define(); // hello"
	});
	pool.addResource({
		name: "jquery.sap.pony2.js",
		getPath: () => "jquery.sap.pony2.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => `sap.
		ui.define
		/*hello*/
				();`
	});
	pool.addResource({
		name: "myRawModule.js",
		getPath: () => "myRawModule.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "(function(){window.mine = {};}());"
	});

	const bundleDefinition = {
		name: `Component-preload.js`,
		defaultFileTypes: [".js"],
		sections: [{
			mode: "preload",
			name: "preload-section",
			filters: [
				"jquery.sap.global.js",
				"jquery.sap.pony1.js",
				"jquery.sap.pony2.js",
				"myModuleUsingGlobalScope.js"
			]
		}, {
			declareRawModules: undefined,
			mode: "raw",
			filters: ["myRawModule.js"],
			sort: undefined
		}, {
			mode: "require",
			filters: ["ui5loader.js"]
		}]
	};

	const builder = new BuilderWithStub(pool);
	const oResult = await builder.createBundle(bundleDefinition, {
		numberOfParts: 1,
		decorateBootstrapModule: true,
		optimize: true
	});
	t.is(oResult.name, "Component-preload.js");
	const expectedContent = `//@ui5-bundle Component-preload.js
window["sap-ui-optimized"] = true;
sap.ui.predefine("jquery.sap.global", [], function(){return {};});
sap.ui.predefine("jquery.sap.pony1"); // hello
sap.
		ui.predefine
		/*hello*/
				("jquery.sap.pony2");
//@ui5-bundle-raw-include myRawModule.js
(function(){window.mine = {};}());
sap.ui.require(["ui5loader"]);
${SOURCE_MAPPING_URL}=Component-preload.js.map
`;
	t.deepEqual(oResult.content, expectedContent, "Bundle should start with optimization and " +
		"should contain:" +
		" preload part from jquery.sap.global-dbg.js" +
		" raw part from myModule.js" +
		" require part from ui5loader.js");
	t.is(oResult.bundleInfo.name, "Component-preload.js", "bundle info name is correct");
	t.deepEqual(oResult.bundleInfo.size, expectedContent.length, "bundle info size is correct");
	t.deepEqual(oResult.bundleInfo.subModules,
		[
			"jquery.sap.global.js",
			"jquery.sap.pony1.js",
			"jquery.sap.pony2.js",
			"myRawModule.js"
		], "bundle info subModules are correct");
	t.is(errorLogStub.callCount, 1, "Error message was called once");
	t.is(
		errorLogStub.getCall(0).args[0],
		"Module myModuleUsingGlobalScope.js requires top level scope and can only " +
			"be embedded as a string (requires 'eval'), which is not supported with specVersion 4.0 and higher. " +
			"For more information, see the UI5 CLI documentation " +
			"https://ui5.github.io/cli/v5/pages/Builder#javascript-files-requiring-top-level-scope",
		"Error message was called for myModuleUsingGlobalScope.js"
	);
});

test("integration (legacy): createBundle Bundle, using predefine calls with allowStringBundling=true", async (t) => {
	const {BuilderWithStub, errorLogStub} = t.context;
	const pool = new ResourcePool();

	pool.addResource({
		name: "myModuleUsingGlobalScope.js",
		getPath: () => "myModuleUsingGlobalScope.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "var magic = {};"
	});
	const bundleDefinition = {
		name: `Component-preload.js`,
		defaultFileTypes: [".js"],
		sections: [{
			mode: "preload",
			name: "preload-section",
			filters: [
				"myModuleUsingGlobalScope.js"
			]
		}]
	};
	const builder = new BuilderWithStub(pool, "1.120.0", true);
	const oResult = await builder.createBundle(bundleDefinition, {
		numberOfParts: 1,
	});
	t.is(oResult.name, "Component-preload.js");
	const expectedContent = `//@ui5-bundle Component-preload.js
sap.ui.require.preload({
	"myModuleUsingGlobalScope.js":'var magic = {};'
},"preload-section");
${SOURCE_MAPPING_URL}=Component-preload.js.map
`;
	t.deepEqual(oResult.content, expectedContent, "Bundle should contain only " +
		"stringified myModuleUsingGlobalScope.js");
	t.is(oResult.bundleInfo.name, "Component-preload.js", "bundle info name is correct");
	t.deepEqual(oResult.bundleInfo.size, expectedContent.length, "bundle info size is correct");
	t.deepEqual(oResult.bundleInfo.subModules,
		[
			"myModuleUsingGlobalScope.js"
		], "bundle info subModules are correct");
	t.is(errorLogStub.callCount, 0, "Error log was not called at all");
});

test("integration: createBundle Bundle, using predefine calls, no optimize", async (t) => {
	const pool = new ResourcePool();
	pool.addResource({
		name: "ui5loader.js",
		getPath: () => "ui5loader.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "(function(__global) {sap.ui.require = function(){};}(window));"
	});
	pool.addResource({ // the pool must contain this to activate optimization markers
		name: "jquery.sap.global-dbg.js",
		getPath: () => "jquery.sap.global-dbg.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "sap.ui.define([], function(){return {};});"
	});
	pool.addResource({
		name: "jquery.sap.global.js",
		getPath: () => "jquery.sap.global.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "sap.ui.define([], function(){return {};});"
	});
	pool.addResource({
		name: "jquery.sap.pony1.js",
		getPath: () => "jquery.sap.pony1.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "sap.ui.define(); // hello"
	});
	pool.addResource({
		name: "jquery.sap.pony2.js",
		getPath: () => "jquery.sap.pony2.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => `sap.
		ui.define
		/*hello*/
				();`
	});
	pool.addResource({
		name: "myRawModule.js",
		getPath: () => "myRawModule.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "(function(){window.mine = {};}());"
	});

	const bundleDefinition = {
		name: `Component-preload.js`,
		defaultFileTypes: [".js"],
		sections: [{
			mode: "preload",
			name: "preload-section",
			filters: [
				"jquery.sap.global.js",
				"jquery.sap.pony1.js",
				"jquery.sap.pony2.js"
			]
		}, {
			declareRawModules: undefined,
			mode: "raw",
			filters: ["myRawModule.js"],
			sort: undefined
		}, {
			mode: "require",
			filters: ["ui5loader.js"]
		}]
	};

	const builder = new Builder(pool);
	const oResult = await builder.createBundle(bundleDefinition, {
		numberOfParts: 1,
		decorateBootstrapModule: true,
		optimize: false
	});
	t.is(oResult.name, "Component-preload.js");
	const expectedContent = `//@ui5-bundle Component-preload.js
window["sap-ui-optimized"] = true;
sap.ui.predefine("jquery.sap.global", [], function(){return {};});
sap.ui.predefine("jquery.sap.pony1"); // hello
sap.
		ui.predefine
		/*hello*/
				("jquery.sap.pony2");
//@ui5-bundle-raw-include myRawModule.js
(function(){window.mine = {};}());
sap.ui.require(["ui5loader"]);
${SOURCE_MAPPING_URL}=Component-preload.js.map
`;
	t.deepEqual(oResult.content, expectedContent, "Bundle should start with optimization and " +
		"should contain:" +
		" preload part from jquery.sap.global-dbg.js" +
		" raw part from myModule.js" +
		" require part from ui5loader.js");
	t.is(oResult.bundleInfo.name, "Component-preload.js", "bundle info name is correct");
	t.deepEqual(oResult.bundleInfo.size, expectedContent.length, "bundle info size is correct");
	t.deepEqual(oResult.bundleInfo.subModules,
		[
			"jquery.sap.global.js",
			"jquery.sap.pony1.js",
			"jquery.sap.pony2.js",
			"myRawModule.js"
		], "bundle info subModules are correct");
});

test("integration(legacy): createBundle Bundle with module requiresTopLevelScope=true", async (t) => {
	const pool = new ResourcePool();

	pool.addResource({
		name: "myModule.js",
		getPath: () => "myModule.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "sap.ui.define(); // hello"
	});
	pool.addResource({
		name: "myModuleUsingGlobalScope.js",
		getPath: () => "myModuleUsingGlobalScope.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "var magic = {};"
	});

	const bundleDefinition = {
		name: `Component-preload.js`,
		defaultFileTypes: [".js"],
		sections: [{
			mode: "preload",
			name: "preload-section",
			filters: [
				"myModule.js",
				"myModuleUsingGlobalScope.js"
			]
		}]
	};

	const builder = new Builder(pool);
	const oResult = await builder.createBundle(bundleDefinition, {
		numberOfParts: 1,
		decorateBootstrapModule: true,
		optimize: false
	});
	t.is(oResult.name, "Component-preload.js");
	const expectedContent = `//@ui5-bundle Component-preload.js
sap.ui.predefine("myModule"); // hello
${SOURCE_MAPPING_URL}=Component-preload.js.map
`;
	t.deepEqual(oResult.content, expectedContent, "Bundle should only contain preload part from myModule");
	t.is(oResult.bundleInfo.name, "Component-preload.js", "bundle info name is correct");
	t.deepEqual(oResult.bundleInfo.size, expectedContent.length, "bundle info size is correct");
	t.deepEqual(oResult.bundleInfo.subModules, ["myModule.js"], "bundle info subModules are correct");
});

test("integration: createBundle (bootstrap bundle, UI5 Version 1.X)", async (t) => {
	const pool = new ResourcePool();
	pool.addResource({
		name: "ui5loader.js",
		getPath: () => "ui5loader.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "(function(__global) {sap.ui.require = function(){};}(window));"
	});
	pool.addResource({
		name: "sap/ui/core/Core.js",
		getPath: () => "sap/ui/core/Core.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "sap.ui.define([],function(){return {};});"
	});

	const bundleDefinition = {
		name: `bootstrap.js`,
		defaultFileTypes: [".js"],
		sections: [{
			mode: "raw",
			filters: ["ui5loader.js"],
			declareRawModules: undefined,
			sort: undefined
		}, {
			mode: "preload",
			filters: ["sap/ui/core/Core.js"],
			resolve: true
		}, {
			mode: "require",
			filters: ["sap/ui/core/Core.js"]
		}]
	};

	const builder = new Builder(pool);
	const oResult = await builder.createBundle(bundleDefinition, {
		numberOfParts: 1,
		decorateBootstrapModule: true,
		addTryCatchRestartWrapper: true,
		optimize: true
	});
	t.is(oResult.name, "bootstrap.js");
	const expectedContent = `//@ui5-bundle bootstrap.js
window["sap-ui-optimized"] = true;
try {
//@ui5-bundle-raw-include ui5loader.js
(function(__global) {sap.ui.require = function(){};}(window));
sap.ui.predefine("sap/ui/core/Core", [],function(){return {};});
sap.ui.require(["sap/ui/core/Core"], (Core) => Core.boot?.());
} catch(oError) {
if (oError.name != "Restart") { throw oError; }
}
${SOURCE_MAPPING_URL}=bootstrap.js.map
`;
	t.deepEqual(oResult.content, expectedContent, "Bundle should start with optimization and " +
		"should contain:" +
		" preload part from jquery.sap.global-dbg.js" +
		" raw part from myModule.js" +
		" require part from ui5loader.js");
	t.is(oResult.bundleInfo.name, "bootstrap.js", "bundle info name is correct");
	t.deepEqual(oResult.bundleInfo.size, expectedContent.length, "bundle info size is correct");
	t.deepEqual(oResult.bundleInfo.subModules, ["ui5loader.js", "sap/ui/core/Core.js"],
		"bundle info subModules are correct");
});

test("integration: createBundle (bootstrap bundle, require section and async true, UI5 Version 1.X)", async (t) => {
	const pool = new ResourcePool();
	pool.addResource({
		name: "ui5loader.js",
		getPath: () => "ui5loader.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "(function(__global) {sap.ui.require = function(){};}(window));"
	});
	pool.addResource({
		name: "sap/ui/core/Core.js",
		getPath: () => "sap/ui/core/Core.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "sap.ui.define([],function(){return {};});"
	});

	const bundleDefinition = {
		name: `bootstrap.js`,
		defaultFileTypes: [".js"],
		sections: [{
			mode: "raw",
			filters: ["ui5loader.js"],
			declareRawModules: undefined,
			sort: undefined
		}, {
			mode: "preload",
			filters: ["sap/ui/core/Core.js"],
			resolve: true
		}, {
			mode: "require",
			filters: ["sap/ui/core/Core.js"],
			async: true
		}]
	};

	const builder = new Builder(pool);
	const oResult = await builder.createBundle(bundleDefinition, {
		numberOfParts: 1,
		decorateBootstrapModule: true,
		addTryCatchRestartWrapper: true,
		optimize: true
	});
	t.is(oResult.name, "bootstrap.js");
	const expectedContent = `//@ui5-bundle bootstrap.js
window["sap-ui-optimized"] = true;
try {
//@ui5-bundle-raw-include ui5loader.js
(function(__global) {sap.ui.require = function(){};}(window));
sap.ui.predefine("sap/ui/core/Core", [],function(){return {};});
sap.ui.require(["sap/ui/core/Core"], (Core) => Core.boot?.());
} catch(oError) {
if (oError.name != "Restart") { throw oError; }
}
${SOURCE_MAPPING_URL}=bootstrap.js.map
`;
	t.deepEqual(oResult.content, expectedContent, "Bundle should start with optimization and " +
		"should contain:" +
		" raw part from ui5loader.js" +
		" require part from sap/ui/core/Core.js");
	t.is(oResult.bundleInfo.name, "bootstrap.js", "bundle info name is correct");
	t.deepEqual(oResult.bundleInfo.size, expectedContent.length, "bundle info size is correct");
	t.deepEqual(oResult.bundleInfo.subModules, ["ui5loader.js", "sap/ui/core/Core.js"],
		"bundle info subModules are correct");
});

test("integration: createBundle (bootstrap bundle, require section and async false, UI5 Version 1.X)", async (t) => {
	const pool = new ResourcePool();
	pool.addResource({
		name: "ui5loader.js",
		getPath: () => "ui5loader.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "(function(__global) {sap.ui.require = function(){};}(window));"
	});
	pool.addResource({
		name: "sap/ui/core/Core.js",
		getPath: () => "sap/ui/core/Core.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "sap.ui.define([],function(){return {};});"
	});

	const bundleDefinition = {
		name: `bootstrap.js`,
		defaultFileTypes: [".js"],
		sections: [{
			mode: "raw",
			filters: ["ui5loader.js"],
			declareRawModules: undefined,
			sort: undefined
		}, {
			mode: "preload",
			filters: ["sap/ui/core/Core.js"],
			resolve: true
		}, {
			mode: "require",
			filters: ["sap/ui/core/Core.js"],
			async: false
		}]
	};

	const builder = new Builder(pool);
	const oResult = await builder.createBundle(bundleDefinition, {
		numberOfParts: 1,
		decorateBootstrapModule: true,
		addTryCatchRestartWrapper: true,
		optimize: true
	});
	t.is(oResult.name, "bootstrap.js");
	const expectedContent = `//@ui5-bundle bootstrap.js
window["sap-ui-optimized"] = true;
try {
//@ui5-bundle-raw-include ui5loader.js
(function(__global) {sap.ui.require = function(){};}(window));
sap.ui.predefine("sap/ui/core/Core", [],function(){return {};});
sap.ui.requireSync("sap/ui/core/Core");
// as this module contains the Core, we ensure that the Core has been booted
sap.ui.getCore?.().boot?.();
} catch(oError) {
if (oError.name != "Restart") { throw oError; }
}
${SOURCE_MAPPING_URL}=bootstrap.js.map
`;
	t.deepEqual(oResult.content, expectedContent, "Bundle should start with optimization and " +
		"should contain:" +
		" preload part from jquery.sap.global-dbg.js" +
		" raw part from myModule.js" +
		" require part from ui5loader.js");
	t.is(oResult.bundleInfo.name, "bootstrap.js", "bundle info name is correct");
	t.deepEqual(oResult.bundleInfo.size, expectedContent.length, "bundle info size is correct");
	t.deepEqual(oResult.bundleInfo.subModules, ["ui5loader.js", "sap/ui/core/Core.js"],
		"bundle info subModules are correct");
});

test("integration: createBundle (bootstrap bundle, raw section, UI5 Version 1.X)", async (t) => {
	const pool = new ResourcePool();
	pool.addResource({
		name: "ui5loader.js",
		getPath: () => "ui5loader.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "(function(__global) {sap.ui.require = function(){};}(window));"
	});
	pool.addResource({
		name: "sap/ui/core/Core.js",
		getPath: () => "sap/ui/core/Core.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "sap.ui.define([],function(){return {};});"
	});

	const bundleDefinition = {
		name: `bootstrap.js`,
		defaultFileTypes: [".js"],
		sections: [{
			mode: "raw",
			filters: ["ui5loader.js"],
			declareRawModules: undefined,
			sort: undefined
		}, {
			mode: "raw",
			filters: ["sap/ui/core/Core.js"]
		}]
	};

	const builder = new Builder(pool);
	const oResult = await builder.createBundle(bundleDefinition, {
		numberOfParts: 1,
		decorateBootstrapModule: true,
		addTryCatchRestartWrapper: true,
		optimize: true
	});
	t.is(oResult.name, "bootstrap.js");
	const expectedContent = `//@ui5-bundle bootstrap.js
window["sap-ui-optimized"] = true;
try {
//@ui5-bundle-raw-include ui5loader.js
(function(__global) {sap.ui.require = function(){};}(window));
//@ui5-bundle-raw-include sap/ui/core/Core.js
sap.ui.define([],function(){return {};});
// as this module contains the Core, we ensure that the Core has been booted
sap.ui.getCore?.().boot?.();
} catch(oError) {
if (oError.name != "Restart") { throw oError; }
}
${SOURCE_MAPPING_URL}=bootstrap.js.map
`;
	t.deepEqual(oResult.content, expectedContent, "Bundle should start with optimization and " +
		"should contain:" +
		" raw part from ui5loader.js" +
		" raw part from sap/ui/core/Core.js");
	t.is(oResult.bundleInfo.name, "bootstrap.js", "bundle info name is correct");
	t.deepEqual(oResult.bundleInfo.size, expectedContent.length, "bundle info size is correct");
	t.deepEqual(oResult.bundleInfo.subModules, ["ui5loader.js", "sap/ui/core/Core.js"],
		"bundle info subModules are correct");
});

test("integration: createBundle (bootstrap bundle, UI5 Version >= 2)", async (t) => {
	const pool = new ResourcePool();
	pool.addResource({
		name: "ui5loader.js",
		getPath: () => "ui5loader.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "(function(__global) {sap.ui.require = function(){};}(window));"
	});
	pool.addResource({
		name: "sap/ui/core/Core.js",
		getPath: () => "sap/ui/core/Core.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "sap.ui.define([],function(){return {};});"
	});

	const bundleDefinition = {
		name: `bootstrap.js`,
		defaultFileTypes: [".js"],
		sections: [{
			mode: "raw",
			filters: ["ui5loader.js"],
			declareRawModules: undefined,
			sort: undefined
		}, {
			mode: "preload",
			filters: ["sap/ui/core/Core.js"],
			resolve: true
		}, {
			mode: "require",
			filters: ["sap/ui/core/Core.js"]
		}]
	};

	const builder = new Builder(pool, "2.0.0");
	const oResult = await builder.createBundle(bundleDefinition, {
		numberOfParts: 1,
		decorateBootstrapModule: true,
		addTryCatchRestartWrapper: true,
		optimize: true
	});
	t.is(oResult.name, "bootstrap.js");
	const expectedContent = `//@ui5-bundle bootstrap.js
window["sap-ui-optimized"] = true;
try {
//@ui5-bundle-raw-include ui5loader.js
(function(__global) {sap.ui.require = function(){};}(window));
sap.ui.predefine("sap/ui/core/Core", [],function(){return {};});
sap.ui.require(["sap/ui/core/Core"]);
} catch(oError) {
if (oError.name != "Restart") { throw oError; }
}
${SOURCE_MAPPING_URL}=bootstrap.js.map
`;
	t.deepEqual(oResult.content, expectedContent, "Bundle should start with optimization and " +
		"should contain:" +
		" raw part from ui5loader.js" +
		" preload part from sap/ui/core/Core.js" +
		" require part from sap/ui/core/Core.js");
	t.is(oResult.bundleInfo.name, "bootstrap.js", "bundle info name is correct");
	t.deepEqual(oResult.bundleInfo.size, expectedContent.length, "bundle info size is correct");
	t.deepEqual(oResult.bundleInfo.subModules, ["ui5loader.js", "sap/ui/core/Core.js"],
		"bundle info subModules are correct");
});

test("integration: createBundle (bootstrap bundle, UI5 Version = 2.0.0-SNAPSHOT)", async (t) => {
	const pool = new ResourcePool();
	pool.addResource({
		name: "ui5loader.js",
		getPath: () => "ui5loader.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "(function(__global) {sap.ui.require = function(){};}(window));"
	});
	pool.addResource({
		name: "sap/ui/core/Core.js",
		getPath: () => "sap/ui/core/Core.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "sap.ui.define([],function(){return {};});"
	});

	const bundleDefinition = {
		name: `bootstrap.js`,
		defaultFileTypes: [".js"],
		sections: [{
			mode: "raw",
			filters: ["ui5loader.js"],
			declareRawModules: undefined,
			sort: undefined
		}, {
			mode: "preload",
			filters: ["sap/ui/core/Core.js"],
			resolve: true
		}, {
			mode: "require",
			filters: ["sap/ui/core/Core.js"]
		}]
	};

	const builder = new Builder(pool, "2.0.0-SNAPSHOT");
	const oResult = await builder.createBundle(bundleDefinition, {
		numberOfParts: 1,
		decorateBootstrapModule: true,
		addTryCatchRestartWrapper: true,
		optimize: true
	});
	t.is(oResult.name, "bootstrap.js");
	const expectedContent = `//@ui5-bundle bootstrap.js
window["sap-ui-optimized"] = true;
try {
//@ui5-bundle-raw-include ui5loader.js
(function(__global) {sap.ui.require = function(){};}(window));
sap.ui.predefine("sap/ui/core/Core", [],function(){return {};});
sap.ui.require(["sap/ui/core/Core"]);
} catch(oError) {
if (oError.name != "Restart") { throw oError; }
}
${SOURCE_MAPPING_URL}=bootstrap.js.map
`;
	t.deepEqual(oResult.content, expectedContent, "Bundle should start with optimization and " +
		"should contain:" +
		" raw part from ui5loader.js" +
		" preload part from sap/ui/core/Core.js" +
		" require part from sap/ui/core/Core.js");
	t.is(oResult.bundleInfo.name, "bootstrap.js", "bundle info name is correct");
	t.deepEqual(oResult.bundleInfo.size, expectedContent.length, "bundle info size is correct");
	t.deepEqual(oResult.bundleInfo.subModules, ["ui5loader.js", "sap/ui/core/Core.js"],
		"bundle info subModules are correct");
});

test("integration: createBundle (bootstrap bundle, require section and async true, UI5 Version >= 2)", async (t) => {
	const pool = new ResourcePool();
	pool.addResource({
		name: "ui5loader.js",
		getPath: () => "ui5loader.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "(function(__global) {sap.ui.require = function(){};}(window));"
	});
	pool.addResource({
		name: "sap/ui/core/Core.js",
		getPath: () => "sap/ui/core/Core.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "sap.ui.define([],function(){return {};});"
	});

	const bundleDefinition = {
		name: `bootstrap.js`,
		defaultFileTypes: [".js"],
		sections: [{
			mode: "raw",
			filters: ["ui5loader.js"],
			declareRawModules: undefined,
			sort: undefined
		}, {
			mode: "preload",
			filters: ["sap/ui/core/Core.js"],
			resolve: true
		}, {
			mode: "require",
			filters: ["sap/ui/core/Core.js"],
			async: true
		}]
	};

	const builder = new Builder(pool, "2.0.0");
	const oResult = await builder.createBundle(bundleDefinition, {
		numberOfParts: 1,
		decorateBootstrapModule: true,
		addTryCatchRestartWrapper: true,
		optimize: true
	});
	t.is(oResult.name, "bootstrap.js");
	const expectedContent = `//@ui5-bundle bootstrap.js
window["sap-ui-optimized"] = true;
try {
//@ui5-bundle-raw-include ui5loader.js
(function(__global) {sap.ui.require = function(){};}(window));
sap.ui.predefine("sap/ui/core/Core", [],function(){return {};});
sap.ui.require(["sap/ui/core/Core"]);
} catch(oError) {
if (oError.name != "Restart") { throw oError; }
}
${SOURCE_MAPPING_URL}=bootstrap.js.map
`;
	t.deepEqual(oResult.content, expectedContent, "Bundle should start with optimization and " +
		"should contain:" +
		" raw part from ui5loader.js" +
		" require part from sap/ui/core/Core.js");
	t.is(oResult.bundleInfo.name, "bootstrap.js", "bundle info name is correct");
	t.deepEqual(oResult.bundleInfo.size, expectedContent.length, "bundle info size is correct");
	t.deepEqual(oResult.bundleInfo.subModules, ["ui5loader.js", "sap/ui/core/Core.js"],
		"bundle info subModules are correct");
});

test("integration: createBundle (bootstrap bundle, require section and async false, UI5 Version >= 2)", async (t) => {
	const pool = new ResourcePool();
	pool.addResource({
		name: "ui5loader.js",
		getPath: () => "ui5loader.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "(function(__global) {sap.ui.require = function(){};}(window));"
	});
	pool.addResource({
		name: "sap/ui/core/Core.js",
		getPath: () => "sap/ui/core/Core.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "sap.ui.define([],function(){return {};});"
	});

	const bundleDefinition = {
		name: `bootstrap.js`,
		defaultFileTypes: [".js"],
		sections: [{
			mode: "raw",
			filters: ["ui5loader.js"],
			declareRawModules: undefined,
			sort: undefined
		}, {
			mode: "preload",
			filters: ["sap/ui/core/Core.js"],
			resolve: true
		}, {
			mode: "require",
			filters: ["sap/ui/core/Core.js"],
			async: false
		}]
	};

	const builder = new Builder(pool, "2.0.0");
	await t.throwsAsync(builder.createBundle(bundleDefinition, {
		numberOfParts: 1,
		decorateBootstrapModule: true,
		addTryCatchRestartWrapper: true,
		optimize: true,
	}, "Requiring sap/ui/core/Core synchronously is not supported as of UI5 Version 2.0"));
});

test("integration: Legacy test: createBundle without ui5loader.js presence also uses modern API", async (t) => {
	const pool = new ResourcePool();
	pool.addResource({
		name: "sap-ui-core.js",
		getPath: () => "sap-ui-core.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "(function(__global) {sap.ui.require = function(){};}(window));"
	});
	pool.addResource({
		name: "jquery.sap.global-dbg.js",
		getPath: () => "jquery.sap.global-dbg.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "sap.ui.define([], function(){/* comment */ return {};});"
	});
	pool.addResource({
		name: "myModule.js",
		getPath: () => "myModule.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "(function(){window.mine = {};}());"
	});

	const bundleDefinition = {
		name: `Component-preload.js`,
		defaultFileTypes: [".js", ".fragment.xml", ".view.xml", ".properties", ".json"],
		sections: [{
			mode: "preload",
			name: "preload-section",
			filters: ["jquery.sap.global-dbg.js"]
		}, {
			declareRawModules: undefined,
			mode: "raw",
			filters: ["myModule.js"],
			sort: undefined
		}, {
			mode: "require",
			filters: ["sap-ui-core.js"],
			async: false
		}]
	};

	const builder = new Builder(pool);
	const oResult = await builder.createBundle(bundleDefinition, {numberOfParts: 1, decorateBootstrapModule: true});
	t.is(oResult.name, "Component-preload.js");
	const expectedContent = `//@ui5-bundle Component-preload.js
sap.ui.predefine("jquery.sap.global-dbg", [], function(){/* comment */ return {};});
//@ui5-bundle-raw-include myModule.js
(function(){window.mine = {};}());
sap.ui.requireSync("sap-ui-core");
${SOURCE_MAPPING_URL}=Component-preload.js.map
`;
	t.deepEqual(oResult.content, expectedContent, "Bundle should start with registerPreloadedModules " +
		"and should contain:" +
		" preload part from jquery.sap.global-dbg.js" +
		" raw part from myModule.js" +
		" require part from sap-ui-core.js");
	t.is(oResult.bundleInfo.name, "Component-preload.js", "bundle info name is correct");
	t.deepEqual(oResult.bundleInfo.size, expectedContent.length, "bundle info size is correct");
	t.deepEqual(oResult.bundleInfo.subModules, ["jquery.sap.global-dbg.js", "myModule.js"],
		"bundle info subModules are correct");
});

test("integration: createBundle (bootstrap bundle, legacy bundle format)", async (t) => {
	const pool = new ResourcePool();
	pool.addResource({
		name: "jquery.sap.global.js",
		getPath: () => "jquery.sap.global.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "(function(__global) {sap.ui.require = function(){};}(window));"
	});
	pool.addResource({
		name: "myRawModule.js",
		getPath: () => "myRawModule.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "(function(){window.mine = {};}());"
	});
	pool.addResource({
		name: "sap/ui/core/Core.js",
		getPath: () => "sap/ui/core/Core.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "sap.ui.define([],function(){return {};});"
	});

	const bundleDefinition = {
		name: `bootstrap.js`,
		defaultFileTypes: [".js"],
		sections: [{
			mode: "raw",
			filters: ["jquery.sap.global.js", "myRawModule.js"],
			sort: false,
			declareRawModules: true
		}, {
			mode: "preload",
			filters: ["sap/ui/core/Core.js"],
			resolve: true
		}, {
			mode: "require",
			filters: ["sap/ui/core/Core.js"],
			async: false
		}]
	};

	const builder = new Builder(pool);
	const oResult = await builder.createBundle(bundleDefinition, {
		numberOfParts: 1,
		decorateBootstrapModule: true,
		addTryCatchRestartWrapper: true,
		optimize: true
	});
	t.is(oResult.name, "bootstrap.js");
	const expectedContent = `//@ui5-bundle bootstrap.js
window["sap-ui-optimized"] = true;
try {
//@ui5-bundle-raw-include jquery.sap.global.js
(function(__global) {sap.ui.require = function(){};}(window));
//@ui5-bundle-raw-include myRawModule.js
(function(){window.mine = {};}());
jQuery.sap.declare('jquery.sap.global', false);
jQuery.sap.declare('myRawModule', false);
sap.ui.predefine("sap/ui/core/Core", [],function(){return {};});
sap.ui.requireSync("sap/ui/core/Core");
// as this module contains the Core, we ensure that the Core has been booted
sap.ui.getCore?.().boot?.();
} catch(oError) {
if (oError.name != "Restart") { throw oError; }
}
${SOURCE_MAPPING_URL}=bootstrap.js.map
`;
	t.deepEqual(oResult.content, expectedContent, "Bundle should start with optimization and " +
		"should contain:" +
		" preload part from jquery.sap.global-dbg.js" +
		" raw part from myModule.js" +
		" require part from ui5loader.js");
	t.is(oResult.bundleInfo.name, "bootstrap.js", "bundle info name is correct");
	t.deepEqual(oResult.bundleInfo.size, expectedContent.length, "bundle info size is correct");
	t.deepEqual(oResult.bundleInfo.subModules, ["jquery.sap.global.js", "myRawModule.js", "sap/ui/core/Core.js"],
		"bundle info subModules are correct");
});

test.serial("integration(legacy): createBundle with bundleInfo with requiresTopLevelScope=true", async (t) => {
	const sillyLogStub = sinon.stub();
	const verboseLogStub = sinon.stub();
	const warnLogStub = sinon.stub();
	const errorLogStub = sinon.stub();
	const myLoggerInstance = {
		silly: sillyLogStub,
		verbose: verboseLogStub,
		warn: warnLogStub,
		error: errorLogStub
	};
	const BuilderWithStub = await esmock("../../../../lib/lbt/bundle/Builder", {
		"@ui5/logger": {
			getLogger: () => myLoggerInstance
		}
	});

	const pool = new ResourcePool();
	pool.addResource({
		name: "a.js",
		getPath: () => "a.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "function One(){return 1;}"
	});
	pool.addResource({
		name: "b.js",
		getPath: () => "b.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "function Two(){return 2;}"
	});
	pool.addResource({
		name: "c2.js",
		getPath: () => "c2.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "function Three(){return 3.2;}"
	});
	pool.addResource({
		name: "c1.js",
		getPath: () => "c1.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "sap.ui.define(() => 3.1);"
	});
	pool.addResource({
		name: "c3.js",
		getPath: () => "c3.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "function Three(){return 3.3;}"
	});
	pool.addResource({
		name: "ui5loader.js",
		getPath: () => "ui5loader.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => ""
	});

	const bundleDefinition = {
		name: `library-preload.js`,
		defaultFileTypes: [".js"],
		sections: [{
			mode: "preload",
			name: "preload-section",
			filters: ["a.js"]
		}, {
			mode: "require",
			filters: ["ui5loader.js"]
		}, {
			mode: "bundleInfo",
			name: "my-custom-bundle.js",
			filters: ["b.js"]
		}, {
			mode: "bundleInfo",
			name: "my-other-custom-bundle.js",
			filters: ["c1.js", "c2.js", "c3.js"]
		}]
	};

	const builder = new BuilderWithStub(pool);
	const oResult = await builder.createBundle(bundleDefinition, {numberOfParts: 1});
	t.is(oResult.name, "library-preload.js");
	const expectedContent = `//@ui5-bundle library-preload.js
sap.ui.require(["ui5loader"]);
sap.ui.loader.config({bundlesUI5:{
"my-custom-bundle.js":[],
"my-other-custom-bundle.js":['c1.js']
}});
${SOURCE_MAPPING_URL}=library-preload.js.map
`;
	t.deepEqual(oResult.content, expectedContent, "Bundle should contain require part from ui5loader.js");
	t.is(oResult.bundleInfo.name, "library-preload.js", "bundle info name is correct");
	t.deepEqual(oResult.bundleInfo.size, expectedContent.length, "bundle info size is correct");
	t.deepEqual(oResult.bundleInfo.subModules, ["c1.js"], "bundle info subModules are correct");

	t.is(warnLogStub.callCount, 0);
	t.is(errorLogStub.callCount, 4);
	t.is(errorLogStub.getCall(0).args[0],
		"Module a.js requires top level scope and can only be embedded as a string " +
		"(requires 'eval'), which is not supported with specVersion 4.0 and higher. " +
		"For more information, see the UI5 CLI documentation " +
		"https://ui5.github.io/cli/v5/pages/Builder#javascript-files-requiring-top-level-scope");
	t.is(errorLogStub.getCall(1).args[0],
		"Module b.js requires top level scope and can only be embedded as a string " +
		"(requires 'eval'), which is not supported with specVersion 4.0 and higher. " +
		"For more information, see the UI5 CLI documentation " +
		"https://ui5.github.io/cli/v5/pages/Builder#javascript-files-requiring-top-level-scope");
	t.is(errorLogStub.getCall(2).args[0],
		"Module c2.js requires top level scope and can only be embedded as a string " +
		"(requires 'eval'), which is not supported with specVersion 4.0 and higher. " +
		"For more information, see the UI5 CLI documentation " +
		"https://ui5.github.io/cli/v5/pages/Builder#javascript-files-requiring-top-level-scope");
	t.is(errorLogStub.getCall(3).args[0],
		"Module c3.js requires top level scope and can only be embedded as a string " +
		"(requires 'eval'), which is not supported with specVersion 4.0 and higher. " +
		"For more information, see the UI5 CLI documentation " +
		"https://ui5.github.io/cli/v5/pages/Builder#javascript-files-requiring-top-level-scope");
});

test.serial("integration: createBundle with bundleInfo", async (t) => {
	const sillyLogStub = sinon.stub();
	const verboseLogStub = sinon.stub();
	const warnLogStub = sinon.stub();
	const errorLogStub = sinon.stub();
	const myLoggerInstance = {
		silly: sillyLogStub,
		verbose: verboseLogStub,
		warn: warnLogStub,
		error: errorLogStub
	};
	const BuilderWithStub = await esmock("../../../../lib/lbt/bundle/Builder", {
		"@ui5/logger": {
			getLogger: () => myLoggerInstance
		}
	});

	const pool = new ResourcePool();
	pool.addResource({
		name: "a.js",
		getPath: () => "a.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "sap.ui.define([], function(){ return 1;});"
	});
	pool.addResource({
		name: "b.js",
		getPath: () => "b.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "sap.ui.define([], function(){ return 2;});"
	});
	pool.addResource({
		name: "c2.js",
		getPath: () => "c2.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "sap.ui.define([], function(){ return 3.2;});"
	});
	pool.addResource({
		name: "c1.js",
		getPath: () => "c1.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "sap.ui.define([], function(){ return 3.1;});"
	});
	pool.addResource({
		name: "c3.js",
		getPath: () => "c3.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "sap.ui.define([], function(){ return 3.3;});"
	});
	pool.addResource({
		name: "ui5loader.js",
		getPath: () => "ui5loader.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => ""
	});
	pool.addResource({
		name: "a.library",
		getPath: () => "a.library",
		string: function() {
			return this.buffer();
		},
		buffer: async () => `<?xml version="1.0" encoding="UTF-8" ?>
<library xmlns="http://www.sap.com/sap.ui.library.xsd" >
	<appData>
		<packaging xmlns="http://www.sap.com/ui5/buildext/packaging" version="2.0" >
			  <module-infos>
				<raw-module name="a.js"
					requiresTopLevelScope="false" />
			</module-infos>
		</packaging>
	</appData>
</library>`
	});

	const bundleDefinition = {
		name: `library-preload.js`,
		defaultFileTypes: [".js"],
		sections: [{
			mode: "preload",
			name: "preload-section",
			filters: ["a.js"]
		}, {
			mode: "require",
			filters: ["ui5loader.js"]
		}, {
			mode: "bundleInfo",
			name: "my-custom-bundle", // without .js, should emit a warning
			filters: ["b.js"]
		}, {
			mode: "bundleInfo",
			name: "my-other-custom-bundle.js", // with .js
			filters: ["c1.js", "c2.js", "c3.js"]
		}]
	};

	const builder = new BuilderWithStub(pool);
	const oResult = await builder.createBundle(bundleDefinition, {numberOfParts: 1, decorateBootstrapModule: true});
	t.is(oResult.name, "library-preload.js");
	const expectedContent = `//@ui5-bundle library-preload.js
window["sap-ui-optimized"] = true;
sap.ui.predefine("a", [], function(){ return 1;});
sap.ui.require(["ui5loader"]);
sap.ui.loader.config({bundlesUI5:{
"my-custom-bundle":['b.js'],
"my-other-custom-bundle.js":['c1.js','c2.js','c3.js']
}});
${SOURCE_MAPPING_URL}=library-preload.js.map
`;
	t.deepEqual(oResult.content, expectedContent, "Bundle " +
		"should contain:" +
		" preload part from a.js" +
		" require part from ui5loader.js");
	t.is(oResult.bundleInfo.name, "library-preload.js", "bundle info name is correct");
	t.deepEqual(oResult.bundleInfo.size, expectedContent.length, "bundle info size is correct");
	t.deepEqual(oResult.bundleInfo.subModules, ["a.js", "b.js", "c1.js", "c2.js", "c3.js"],
		"bundle info subModules are correct");

	t.is(warnLogStub.callCount, 1);
	t.deepEqual(warnLogStub.getCall(0).args, [
		`BundleInfo section name 'my-custom-bundle' is missing a file extension. ` +
		`The info might not work as expected. ` +
		`The name must match the bundle filename (incl. extension such as '.js')`
	]);

	t.is(errorLogStub.callCount, 0);
});

test.serial("integration: createBundle with depCache", async (t) => {
	const pool = new ResourcePool();
	pool.addResource({
		name: "a.js",
		getPath: () => "a.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "sap.ui.define([\"./b\", \"./c2\"],function(b, c){return {};});"
	});
	pool.addResource({
		name: "b.js",
		getPath: () => "b.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "function Two(){return 2;}"
	});
	pool.addResource({
		name: "c2.js",
		getPath: () => "c2.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "sap.ui.define([\"./c1\", \"./c3\"],function(c1, c3){return {};});"
	});
	pool.addResource({
		name: "c1.js",
		getPath: () => "c1.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "function Three(){return 3.1;}"
	});
	pool.addResource({
		name: "c3.js",
		getPath: () => "c3.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "function Three(){return 3.3;}"
	});
	pool.addResource({
		name: "a.library",
		getPath: () => "a.library",
		string: function() {
			return this.buffer();
		},
		buffer: async () => `<?xml version="1.0" encoding="UTF-8" ?>
<library xmlns="http://www.sap.com/sap.ui.library.xsd" >
	<appData>
		<packaging xmlns="http://www.sap.com/ui5/buildext/packaging" version="2.0" >
			  <module-infos>
				<raw-module name="a.js"
					requiresTopLevelScope="false" />
			</module-infos>
		</packaging>
	</appData>
</library>`
	});

	const bundleDefinition = {
		name: `library-depCache-preload.js`,
		sections: [{
			mode: "preload",
			name: "preload-section",
			filters: ["a.js"]
		}, {
			mode: "depCache",
			filters: ["*.js"]
		}]
	};

	const builder = new Builder(pool);
	const oResult = await builder.createBundle(bundleDefinition, {});
	t.is(oResult.name, "library-depCache-preload.js");
	const expectedContent = `//@ui5-bundle library-depCache-preload.js
sap.ui.predefine("a", ["./b", "./c2"],function(b, c){return {};});
sap.ui.loader.config({depCacheUI5:{
"a.js": ["b.js","c2.js"],
"c2.js": ["c1.js","c3.js"],
}});
${SOURCE_MAPPING_URL}=library-depCache-preload.js.map
`;
	t.deepEqual(oResult.content, expectedContent, "Bundle " +
		"should contain:" +
		" preload part from a.js" +
		" depCache part from a.js && c2.js");
	t.is(oResult.bundleInfo.name, "library-depCache-preload.js", "bundle info name is correct");
	t.deepEqual(oResult.bundleInfo.size, expectedContent.length, "bundle info size is correct");
	t.deepEqual(oResult.bundleInfo.subModules, ["a.js", "c2.js"],
		"bundle info subModules are correct");
});

test.serial("integration: createBundle with depCache with splitted modules", async (t) => {
	const resolvedModulesCount = 10;
	const pool = new ResourcePool();

	// Builds N resources by adding provided "dependencies" as resource dependencies.
	// Also adds the remaining I resources into dependency list
	const buildDependencies = function(count, namespace, dependencies = []) {
		return new Array(count).fill(null).map((val, index, arr) => {
			const strDeps = dependencies.map((dep) => "\"" + dep + "\"");
			const deps = dependencies.map((val, i) => `b${i}`);
			for (let i = index + 1; i < arr.length; i++ ) {
				strDeps.push(`"${namespace}${i}"`);
				deps.push(`a${i}`);
			}

			const curResourceName = `${namespace}${index}`;
			pool.addResource({
				name: `${curResourceName}.js`,
				getPath: () => `${curResourceName}.js`,
				string: function() {
					return this.buffer();
				},
				buffer: async () => `sap.ui.define([${strDeps.join(", ")}],function(${deps.join(", ")}){return {};});`
			});

			return curResourceName;
		});
	};

	const nonCachedDependencies = buildDependencies(5, "fizz/buzz/b");
	const cachedDependencies = buildDependencies(resolvedModulesCount, "foo/bar/a", nonCachedDependencies);

	const bundleDefinition = {
		name: `library-depCache-preload.js`,
		sections: [{
			mode: "depCache",
			filters: ["foo/bar/**"]
		}]
	};

	const builder = new Builder(pool);
	const oResult = await builder.createBundle(bundleDefinition, {numberOfParts: 2});
	t.is(oResult.length, 2, "The bundle got split into 2 parts");

	t.falsy(
		oResult[0].bundleInfo.subModules.find((module) =>
			oResult[1].bundleInfo.subModules.includes(module)
		), "Submodules do not overlap"
	);

	const allSubmodules = [...oResult[0].bundleInfo.subModules, ...oResult[1].bundleInfo.subModules];
	t.is(allSubmodules.length, resolvedModulesCount, `${resolvedModulesCount} of all defined modules in the pool are actually cached as the filter is only for foo/bar namespace`);
	t.deepEqual(
		allSubmodules.sort(),
		cachedDependencies.sort().map((dep) => `${dep}.js`),
		"Cached dependencies are the correct ones"
	);
	t.true(allSubmodules.every((module) => module.startsWith("foo/bar")), "Every (included) submodule starts with foo/bar namespace. The rest are filtered.");
});

test.serial("integration: createBundle with depCache with NO dependencies", async (t) => {
	const pool = new ResourcePool();
	pool.addResource({
		name: "a.js",
		getPath: () => "a.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "sap.ui.define([],function(){return {};});"
	});
	pool.addResource({
		name: "b.js",
		getPath: () => "b.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "function Two(){return 2;}"
	});
	pool.addResource({
		name: "c2.js",
		getPath: () => "c2.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "sap.ui.define([],function(){return {};});"
	});
	pool.addResource({
		name: "c1.js",
		getPath: () => "c1.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "function Three(){return 3.1;}"
	});
	pool.addResource({
		name: "c3.js",
		getPath: () => "c3.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "function Three(){return 3.3;}"
	});
	pool.addResource({
		name: "a.library",
		getPath: () => "a.library",
		string: function() {
			return this.buffer();
		},
		buffer: async () => `<?xml version="1.0" encoding="UTF-8" ?>
<library xmlns="http://www.sap.com/sap.ui.library.xsd" >
	<appData>
		<packaging xmlns="http://www.sap.com/ui5/buildext/packaging" version="2.0" >
			  <module-infos>
				<raw-module name="a.js"
					requiresTopLevelScope="false" />
			</module-infos>
		</packaging>
	</appData>
</library>`
	});

	const bundleDefinition = {
		name: `library-depCache-preload.js`,
		sections: [{
			mode: "preload",
			name: "preload-section",
			filters: ["a.js"]
		}, {
			mode: "depCache",
			filters: ["*.js"]
		}]
	};

	const builder = new Builder(pool);
	const oResult = await builder.createBundle(bundleDefinition, {});
	t.is(oResult.name, "library-depCache-preload.js");
	const expectedContent = `//@ui5-bundle library-depCache-preload.js
sap.ui.predefine("a", [],function(){return {};});
${SOURCE_MAPPING_URL}=library-depCache-preload.js.map
`;
	t.deepEqual(oResult.content, expectedContent, "Bundle " +
		"should contain:" +
		" preload part from a.js" +
		" depCache part from a.js && c2.js");
	t.is(oResult.bundleInfo.name, "library-depCache-preload.js", "bundle info name is correct");
	t.deepEqual(oResult.bundleInfo.size, expectedContent.length, "bundle info size is correct");
	t.deepEqual(oResult.bundleInfo.subModules, ["a.js", "c2.js"],
		"bundle info subModules are correct");
});

test("integration: createBundle using predefine calls with source maps and a single, simple source", async (t) => {
	const pool = new ResourcePool();

	// jquery.sap.global-dbg.js:
	// /* Some comment */
	// sap.ui.define([], function (){
	// 	console.log("Put me on a map!");
	// 	return {};
	// });

	const originalSourceMap = {
		"version": 3,
		"sources":
		[
			"jquery.sap.global-dbg.js"
		],
		"names":
		[
			"sap",
			"ui",
			"define",
			"console",
			"log"
		],
		"mappings": "AACAA,IAAIC,GAAGC,OAAO,GAAI,WACjBC,QAAQC,IAAI,oBACZ,MAAO",
		"file": "jquery.sap.global.js"
	};
	pool.addResource({
		name: "jquery.sap.global.js.map",
		getPath: () => "jquery.sap.global.js.map",
		buffer: async () => JSON.stringify(originalSourceMap)
	});
	pool.addResource({
		name: "jquery.sap.global.js",
		getPath: () => "jquery.sap.global.js",
		buffer: async () => `sap.ui.define([],function(){console.log("Put me on a map!");return{}});
${SOURCE_MAPPING_URL}=jquery.sap.global.js.map`
	});

	const bundleDefinition = {
		name: `Component-preload.js`,
		defaultFileTypes: [".js"],
		sections: [{
			mode: "preload",
			name: "preload-section",
			filters: [
				"jquery.sap.global.js"
			]
		}]
	};

	const builder = new Builder(pool);
	const oResult = await builder.createBundle(bundleDefinition, {
		optimize: false
	});
	t.is(oResult.name, "Component-preload.js");
	const expectedContent = `//@ui5-bundle Component-preload.js
sap.ui.predefine("jquery.sap.global", [],function(){console.log("Put me on a map!");return{}});
${SOURCE_MAPPING_URL}=Component-preload.js.map
`;
	t.deepEqual(oResult.content, expectedContent, "Correct bundle content");
	t.is(oResult.bundleInfo.name, "Component-preload.js", "bundle info name is correct");
	t.deepEqual(oResult.bundleInfo.size, expectedContent.length, "bundle info size is correct");
	t.deepEqual(oResult.bundleInfo.subModules,
		[
			"jquery.sap.global.js"
		], "bundle info subModules are correct");
	const indexMap = JSON.parse(oResult.sourceMap);
	t.is(indexMap.sections.length, 1, "Bundle index source map contains one section");
	t.deepEqual(indexMap.sections[0].offset, {
		line: 1,
		column: 0
	}, "Section has correct offset");

	const expectedSourceMap = {
		"version": 3,
		"sources":
		[
			"jquery.sap.global-dbg.js"
		],
		"names":
		[
			"sap",
			"ui",
			"define",
			"console",
			"log"
		],
		"mappings": "AACAA,IAAIC,GAAGC,+BAAO,GAAI,WACjBC,QAAQC,IAAI,oBACZ,MAAO",
		"sourceRoot": ""
	};
	t.deepEqual(indexMap.sections[0].map, expectedSourceMap, "Section contains correct map");
});

test("integration: createBundle using predefine calls with source maps and a single, multi-line source", async (t) => {
	const pool = new ResourcePool();

	// jquery.sap.global-dbg.js:
	// /* Some comment */
	// sap.
	// ui.
	// define(
	// [
	// ], function (){
	// 	console.log("Put me on a map!");
	// 	return {};
	// });

	const originalSourceMap = {
		"version": 3,
		"sources":
		[
			"jquery.sap.global-dbg.js"
		],
		"names":
		[
			"sap",
			"ui",
			"define",
			"console",
			"log"
		],
		"mappings": "AACAA,IACAC,GACAC,OACA,GACG,WACFC,QAAQC,IAAI,oBACZ,MAAO",
		"file": "jquery.sap.global.js"
	};
	pool.addResource({
		name: "jquery.sap.global.js.map",
		getPath: () => "jquery.sap.global.js.map",
		buffer: async () => JSON.stringify(originalSourceMap)
	});
	pool.addResource({
		name: "jquery.sap.global.js",
		getPath: () => "jquery.sap.global.js",
		buffer: async () => `sap.ui.define([],function(){console.log("Put me on a map!");return{}});
${SOURCE_MAPPING_URL}=jquery.sap.global.js.map`
	});

	const bundleDefinition = {
		name: `Component-preload.js`,
		defaultFileTypes: [".js"],
		sections: [{
			mode: "preload",
			name: "preload-section",
			filters: [
				"jquery.sap.global.js"
			]
		}]
	};

	const builder = new Builder(pool);
	const oResult = await builder.createBundle(bundleDefinition, {
		numberOfParts: 1,
		decorateBootstrapModule: true,
		optimize: false
	});
	t.is(oResult.name, "Component-preload.js");
	const expectedContent = `//@ui5-bundle Component-preload.js
sap.ui.predefine("jquery.sap.global", [],function(){console.log("Put me on a map!");return{}});
${SOURCE_MAPPING_URL}=Component-preload.js.map
`;
	t.deepEqual(oResult.content, expectedContent, "Correct bundle content");
	t.is(oResult.bundleInfo.name, "Component-preload.js", "bundle info name is correct");
	t.deepEqual(oResult.bundleInfo.size, expectedContent.length, "bundle info size is correct");
	t.deepEqual(oResult.bundleInfo.subModules,
		[
			"jquery.sap.global.js"
		], "bundle info subModules are correct");
	const indexMap = JSON.parse(oResult.sourceMap);
	t.is(indexMap.sections.length, 1, "Bundle index source map contains one section");
	t.deepEqual(indexMap.sections[0].offset, {
		line: 1,
		column: 0
	}, "Section has correct offset");

	const expectedSourceMap = {
		"version": 3,
		"sources":
		[
			"jquery.sap.global-dbg.js"
		],
		"names":
		[
			"sap",
			"ui",
			"define",
			"console",
			"log"
		],
		"mappings": "AACAA,IACAC,GACAC,+BACA,GACG,WACFC,QAAQC,IAAI,oBACZ,MAAO",
		"sourceRoot": ""
	};
	t.deepEqual(indexMap.sections[0].map, expectedSourceMap, "Section contains correct map");
});

test("integration: createBundle using predefine calls with source maps and a single source with non-executable code in 1st line", async (t) => {
	const pool = new ResourcePool();

	// jquery.sap.global-dbg.js:
	// /*!
	//  * OpenUI5
	//  * (c) Copyright 2009-2021 SAP SE or an SAP affiliate company.
	//  * Licensed under the Apache License, Version 2.0 - see LICENSE.txt.
	//  */
	// /*global XMLHttpRequest, localStorage, alert, document */
	// /**
	//  * @namespace jQuery
	//  * @public
	//  */
	// sap.ui.define([
	// 	// new sap/base/* modules
	// 	"sap/base/util/now", "sap/base/util/Version", "sap/base/assert", "sap/base/Log"
	// ], function(now, Version, assert, Log) {
	// 	return now;
	// });

	const originalSourceMap = {
		"version": 3,
		"sources":
		[
			"jquery.sap.global-dbg.js"
		],
		"names":
		[
			"sap",
			"ui",
			"define",
			"now",
			"Version",
			"assert",
			"Log"
		],
		"mappings": ";;;;;AAYAA,IAAIC,GAAGC,OAAO,CAEb,oBAAqB,wBAAyB,kBAAmB,gBAC/D,SAASC,EAAKC,EAASC,EAAQC,GACjC,OAAOH",
		"file": "jquery.sap.global.js"
	};
	pool.addResource({
		name: "jquery.sap.global.js.map",
		getPath: () => "jquery.sap.global.js.map",
		buffer: async () => JSON.stringify(originalSourceMap)
	});
	pool.addResource({
		name: "jquery.sap.global.js",
		getPath: () => "jquery.sap.global.js",
		buffer: async () => `/*!
 * OpenUI5
 * (c) Copyright 2009-2021 SAP SE or an SAP affiliate company.
 * Licensed under the Apache License, Version 2.0 - see LICENSE.txt.
 */
sap.ui.define(["sap/base/util/now","sap/base/util/Version","sap/base/assert","sap/base/Log"],function(s,a,e,i){return s});
${SOURCE_MAPPING_URL}=jquery.sap.global.js.map`
	});

	const bundleDefinition = {
		name: `Component-preload.js`,
		defaultFileTypes: [".js"],
		sections: [{
			mode: "preload",
			name: "preload-section",
			filters: [
				"jquery.sap.global.js"
			]
		}]
	};

	const builder = new Builder(pool);
	const oResult = await builder.createBundle(bundleDefinition, {
		numberOfParts: 1,
		decorateBootstrapModule: true,
		optimize: false
	});
	t.is(oResult.name, "Component-preload.js");
	const expectedContent = `//@ui5-bundle Component-preload.js
/*!
 * OpenUI5
 * (c) Copyright 2009-2021 SAP SE or an SAP affiliate company.
 * Licensed under the Apache License, Version 2.0 - see LICENSE.txt.
 */
sap.ui.predefine("jquery.sap.global", ["sap/base/util/now","sap/base/util/Version","sap/base/assert","sap/base/Log"],function(s,a,e,i){return s});
${SOURCE_MAPPING_URL}=Component-preload.js.map
`;
	t.deepEqual(oResult.content, expectedContent, "Correct bundle content");
	t.is(oResult.bundleInfo.name, "Component-preload.js", "bundle info name is correct");
	t.deepEqual(oResult.bundleInfo.size, expectedContent.length, "bundle info size is correct");
	t.deepEqual(oResult.bundleInfo.subModules,
		[
			"jquery.sap.global.js"
		], "bundle info subModules are correct");
	const indexMap = JSON.parse(oResult.sourceMap);
	t.is(indexMap.sections.length, 1, "Bundle index source map contains one section");
	t.deepEqual(indexMap.sections[0].offset, {
		line: 1,
		column: 0
	}, "Section has correct offset");

	const expectedSourceMap = {
		"version": 3,
		"sources":
		[
			"jquery.sap.global-dbg.js"
		],
		"names":
		[
			"sap",
			"ui",
			"define",
			"now",
			"Version",
			"assert",
			"Log"
		],
		"mappings": "AAAA;;;;;AAYAA,IAAIC,GAAGC,+BAAO,CAEb,oBAAqB,wBAAyB,kBAAmB,gBAC/D,SAASC,EAAKC,EAASC,EAAQC,GACjC,OAAOH",
		"sourceRoot": ""
	};
	t.deepEqual(indexMap.sections[0].map, expectedSourceMap, "Section contains correct map");
});

test("integration: createBundle using predefine calls with source maps and multiple sources", async (t) => {
	const pool = new ResourcePool();

	// jquery.sap.global-dbg.js:
	// /*!
	//  * OpenUI5
	//  * (c) Copyright 2009-2021 SAP SE or an SAP affiliate company.
	//  * Licensed under the Apache License, Version 2.0 - see LICENSE.txt.
	//  */
	// /*global XMLHttpRequest, localStorage, alert, document */
	// /**
	//  * @namespace jQuery
	//  * @public
	//  */
	// sap.ui.define([
	// 	// new sap/base/* modules
	// 	"sap/base/util/now", "sap/base/util/Version", "sap/base/assert", "sap/base/Log"
	// ], function(now, Version, assert, Log) {
	// 	return now;
	// });

	const originalGlobalSourceMap = {
		"version": 3,
		"sources":
		[
			"jquery.sap.global-dbg.js"
		],
		"names":
		[
			"sap",
			"ui",
			"define",
			"now",
			"Version",
			"assert",
			"Log"
		],
		"mappings": ";;;;;AAYAA,IAAIC,GAAGC,OAAO,CAEb,oBAAqB,wBAAyB,kBAAmB,gBAC/D,SAASC,EAAKC,EAASC,EAAQC,GACjC,OAAOH",
		"file": "jquery.sap.global.js"
	};
	pool.addResource({
		name: "jquery.sap.global.js.map",
		getPath: () => "jquery.sap.global.js.map",
		buffer: async () => JSON.stringify(originalGlobalSourceMap)
	});
	pool.addResource({
		name: "jquery.sap.global.js",
		getPath: () => "jquery.sap.global.js",
		buffer: async () => `/*!
 * OpenUI5
 * (c) Copyright 2009-2021 SAP SE or an SAP affiliate company.
 * Licensed under the Apache License, Version 2.0 - see LICENSE.txt.
 */
sap.ui.define(["sap/base/util/now","sap/base/util/Version","sap/base/assert","sap/base/Log"],function(s,a,e,i){return s});
${SOURCE_MAPPING_URL}=jquery.sap.global.js.map`
	});

	// jquery.sap.dom-dbg.js:
	// /*!
	//  * OpenUI5
	//  * (c) Copyright 2009-2021 SAP SE or an SAP affiliate company.
	//  * Licensed under the Apache License, Version 2.0 - see LICENSE.txt.
	//  */
	// // Provides functionality related to DOM analysis and manipulation which is not provided by jQuery itself.
	// sap.ui.define([
	// 	'jquery.sap.global', 'sap/ui/dom/containsOrEquals',
	// 	'sap/ui/core/syncStyleClass', 'sap/ui/dom/getOwnerWindow', 'sap/ui/dom/getScrollbarSize',
	// 	'sap/ui/dom/denormalizeScrollLeftRTL', 'sap/ui/dom/denormalizeScrollBeginRTL',
	// 	'sap/ui/dom/units/Rem', 'sap/ui/dom/jquery/Aria',
	// 	'sap/ui/dom/jquery/Selection', 'sap/ui/dom/jquery/zIndex', 'sap/ui/dom/jquery/parentByAttribute',
	// 	'sap/ui/dom/jquery/cursorPos', 'sap/ui/dom/jquery/selectText', 'sap/ui/dom/jquery/getSelectedText',
	// 	'sap/ui/dom/jquery/rect', 'sap/ui/dom/jquery/rectContains', 'sap/ui/dom/jquery/Focusable',
	// 	'sap/ui/dom/jquery/hasTabIndex', 'sap/ui/dom/jquery/scrollLeftRTL', 'sap/ui/dom/jquery/scrollRightRTL', 'sap/ui/dom/jquery/Selectors'
	// ], function(jQuery, domContainsOrEquals, fnSyncStyleClass, domGetOwnerWindow,
	// 	domGetScrollbarSize, domDenormalizeScrollLeftRTL, domDenormalizeScrollBeginRTL, domUnitsRem
	// 	/*
	// 	jqueryAria,
	// 	jquerySelection,
	// 	jqueryzIndex,
	// 	jqueryParentByAttribute,
	// 	jqueryCursorPos,
	// 	jquerySelectText,
	// 	jqueryGetSelectedText,
	// 	jqueryRect,
	// 	jqueryRectContains,
	// 	jqueryFocusable,
	// 	jqueryHasTabIndex,
	// 	jqueryScrollLeftRTL,
	// 	jqueryScrollRightRTL,
	// 	jquerySelectors*/
	// ) {
	// 	"use strict";
	// 	/**
	// 	 * Shortcut for document.getElementById().
	// 	 *
	// 	 * @param {string} sId The id of the DOM element to return
	// 	 * @param {Window} [oWindow=window] The window (optional)
	// 	 * @return {Element} The DOMNode identified by the given sId
	// 	 * @public
	// 	 * @since 0.9.0
	// 	 * @deprecated since 1.58 use <code>document.getElementById</code> instead
	// 	 */
	// 	jQuery.sap.domById = function domById(sId, oWindow) {
	// 		return sId ? (oWindow || window).document.getElementById(sId) : null;
	// 	};
	// 	return jQuery;
	// });

	const originalDomSourceMap = {
		"version": 3,
		"sources":
		[
			"jquery.sap.dom-dbg.js"
		],
		"names":
		[
			"sap",
			"ui",
			"define",
			"jQuery",
			"domContainsOrEquals",
			"fnSyncStyleClass",
			"domGetOwnerWindow",
			"domGetScrollbarSize",
			"domDenormalizeScrollLeftRTL",
			"domDenormalizeScrollBeginRTL",
			"domUnitsRem",
			"domById",
			"sId",
			"oWindow",
			"window",
			"document",
			"getElementById"
		],
		"mappings": ";;;;;AAOAA,IAAIC,GAAGC,OAAO,CACb,oBAAqB,8BACrB,6BAA8B,4BAA6B,8BAC3D,sCAAuC,uCACvC,uBAAwB,yBACxB,8BAA+B,2BAA4B,sCAC3D,8BAA+B,+BAAgC,oCAC/D,yBAA0B,iCAAkC,8BAC5D,gCAAiC,kCAAmC,mCAAoC,+BACtG,SAASC,OAAQC,EAAqBC,EAAkBC,EAC1DC,EAAqBC,EAA6BC,EAA8BC,GAiBhF,aAYAP,OAAOH,IAAIW,QAAU,SAASA,EAAQC,EAAKC,GAC1C,OAAOD,GAAOC,GAAWC,QAAQC,SAASC,eAAeJ,GAAO,MAGjE,OAAOT",
		"file": "jquery.sap.dom.js"
	};
	pool.addResource({
		name: "jquery.sap.dom.js.map",
		getPath: () => "jquery.sap.dom.js.map",
		buffer: async () => JSON.stringify(originalDomSourceMap)
	});
	pool.addResource({
		name: "jquery.sap.dom.js",
		getPath: () => "jquery.sap.dom.js",
		buffer: async () => `/*!
 * OpenUI5
 * (c) Copyright 2009-2021 SAP SE or an SAP affiliate company.
 * Licensed under the Apache License, Version 2.0 - see LICENSE.txt.
 */
sap.ui.define(["jquery.sap.global","sap/ui/dom/containsOrEquals","sap/ui/core/syncStyleClass","sap/ui/dom/getOwnerWindow","sap/ui/dom/getScrollbarSize","sap/ui/dom/denormalizeScrollLeftRTL","sap/ui/dom/denormalizeScrollBeginRTL","sap/ui/dom/units/Rem","sap/ui/dom/jquery/Aria","sap/ui/dom/jquery/Selection","sap/ui/dom/jquery/zIndex","sap/ui/dom/jquery/parentByAttribute","sap/ui/dom/jquery/cursorPos","sap/ui/dom/jquery/selectText","sap/ui/dom/jquery/getSelectedText","sap/ui/dom/jquery/rect","sap/ui/dom/jquery/rectContains","sap/ui/dom/jquery/Focusable","sap/ui/dom/jquery/hasTabIndex","sap/ui/dom/jquery/scrollLeftRTL","sap/ui/dom/jquery/scrollRightRTL","sap/ui/dom/jquery/Selectors"],function(jQuery,e,u,o,s,i,r,a){"use strict";jQuery.sap.domById=function e(u,o){return u?(o||window).document.getElementById(u):null};return jQuery});
${SOURCE_MAPPING_URL}=jquery.sap.dom.js.map`
	});

	const bundleDefinition = {
		name: `Component-preload.js`,
		defaultFileTypes: [".js"],
		sections: [{
			mode: "preload",
			name: "preload-section",
			filters: [
				"jquery.sap.global.js",
				"jquery.sap.dom.js"
			]
		}]
	};

	const builder = new Builder(pool);
	const oResult = await builder.createBundle(bundleDefinition, {
		numberOfParts: 1,
		decorateBootstrapModule: true,
		optimize: false
	});
	t.is(oResult.name, "Component-preload.js");
	const expectedContent = `//@ui5-bundle Component-preload.js
/*!
 * OpenUI5
 * (c) Copyright 2009-2021 SAP SE or an SAP affiliate company.
 * Licensed under the Apache License, Version 2.0 - see LICENSE.txt.
 */
sap.ui.predefine("jquery.sap.dom", ["jquery.sap.global","sap/ui/dom/containsOrEquals","sap/ui/core/syncStyleClass","sap/ui/dom/getOwnerWindow","sap/ui/dom/getScrollbarSize","sap/ui/dom/denormalizeScrollLeftRTL","sap/ui/dom/denormalizeScrollBeginRTL","sap/ui/dom/units/Rem","sap/ui/dom/jquery/Aria","sap/ui/dom/jquery/Selection","sap/ui/dom/jquery/zIndex","sap/ui/dom/jquery/parentByAttribute","sap/ui/dom/jquery/cursorPos","sap/ui/dom/jquery/selectText","sap/ui/dom/jquery/getSelectedText","sap/ui/dom/jquery/rect","sap/ui/dom/jquery/rectContains","sap/ui/dom/jquery/Focusable","sap/ui/dom/jquery/hasTabIndex","sap/ui/dom/jquery/scrollLeftRTL","sap/ui/dom/jquery/scrollRightRTL","sap/ui/dom/jquery/Selectors"],function(jQuery,e,u,o,s,i,r,a){"use strict";jQuery.sap.domById=function e(u,o){return u?(o||window).document.getElementById(u):null};return jQuery});
/*!
 * OpenUI5
 * (c) Copyright 2009-2021 SAP SE or an SAP affiliate company.
 * Licensed under the Apache License, Version 2.0 - see LICENSE.txt.
 */
sap.ui.predefine("jquery.sap.global", ["sap/base/util/now","sap/base/util/Version","sap/base/assert","sap/base/Log"],function(s,a,e,i){return s});
${SOURCE_MAPPING_URL}=Component-preload.js.map
`;
	t.deepEqual(oResult.content, expectedContent, "Correct bundle content");
	t.is(oResult.bundleInfo.name, "Component-preload.js", "bundle info name is correct");
	t.deepEqual(oResult.bundleInfo.size, expectedContent.length, "bundle info size is correct");
	t.deepEqual(oResult.bundleInfo.subModules,
		[
			"jquery.sap.dom.js",
			"jquery.sap.global.js"
		], "bundle info subModules are correct");
	const indexMap = JSON.parse(oResult.sourceMap);
	t.is(indexMap.sections.length, 2, "Bundle index source map contains two sections");
	t.deepEqual(indexMap.sections[0].offset, {
		line: 1,
		column: 0
	}, "Section one has correct offset");

	const expectedSourceMap1 = {
		"version": 3,
		"sources":
		[
			"jquery.sap.dom-dbg.js"
		],
		"names":
		[
			"sap",
			"ui",
			"define",
			"jQuery",
			"domContainsOrEquals",
			"fnSyncStyleClass",
			"domGetOwnerWindow",
			"domGetScrollbarSize",
			"domDenormalizeScrollLeftRTL",
			"domDenormalizeScrollBeginRTL",
			"domUnitsRem",
			"domById",
			"sId",
			"oWindow",
			"window",
			"document",
			"getElementById"
		],
		"mappings": "AAAA;;;;;AAOAA,IAAIC,GAAGC,4BAAO,CACb,oBAAqB,8BACrB,6BAA8B,4BAA6B,8BAC3D,sCAAuC,uCACvC,uBAAwB,yBACxB,8BAA+B,2BAA4B,sCAC3D,8BAA+B,+BAAgC,oCAC/D,yBAA0B,iCAAkC,8BAC5D,gCAAiC,kCAAmC,mCAAoC,+BACtG,SAASC,OAAQC,EAAqBC,EAAkBC,EAC1DC,EAAqBC,EAA6BC,EAA8BC,GAiBhF,aAYAP,OAAOH,IAAIW,QAAU,SAASA,EAAQC,EAAKC,GAC1C,OAAOD,GAAOC,GAAWC,QAAQC,SAASC,eAAeJ,GAAO,MAGjE,OAAOT",
		"sourceRoot": ""
	};
	t.deepEqual(indexMap.sections[0].map, expectedSourceMap1, "Section one contains correct map");
	t.deepEqual(indexMap.sections[1].offset, {
		line: 7,
		column: 0
	}, "Section two has correct offset");

	const expectedSourceMap2 = {
		"version": 3,
		"sources":
		[
			"jquery.sap.global-dbg.js"
		],
		"names":
		[
			"sap",
			"ui",
			"define",
			"now",
			"Version",
			"assert",
			"Log"
		],
		"mappings": "AAAA;;;;;AAYAA,IAAIC,GAAGC,+BAAO,CAEb,oBAAqB,wBAAyB,kBAAmB,gBAC/D,SAASC,EAAKC,EAASC,EAAQC,GACjC,OAAOH",
		"sourceRoot": ""
	};
	t.deepEqual(indexMap.sections[1].map, expectedSourceMap2, "Section two contains correct map");
});

test("integration: createBundle using predefine calls with source maps and multiple sources 2", async (t) => {
	const pool = new ResourcePool();

	// jquery.sap.global-dbg.js:
	// /*!
	//  * OpenUI5
	//  * (c) Copyright 2009-2021 SAP SE or an SAP affiliate company.
	//  * Licensed under the Apache License, Version 2.0 - see LICENSE.txt.
	//  */
	// /*global XMLHttpRequest, localStorage, alert, document */
	// /**
	//  * @namespace jQuery
	//  * @public
	//  */
	// sap.ui.define([
	// 	// new sap/base/* modules
	// 	"sap/base/util/now", "sap/base/util/Version", "sap/base/assert", "sap/base/Log"
	// ], function(now, Version, assert, Log) {
	// 	return now;
	// });

	const originalGlobalSourceMap = {
		"version": 3,
		"sources":
		[
			"jquery.sap.global-dbg.js"
		],
		"names":
		[
			"sap",
			"ui",
			"define",
			"now",
			"Version",
			"assert",
			"Log"
		],
		"mappings": ";;;;;AAYAA,IAAIC,GAAGC,OAAO,CAEb,oBAAqB,wBAAyB,kBAAmB,gBAC/D,SAASC,EAAKC,EAASC,EAAQC,GACjC,OAAOH",
		"file": "jquery.sap.global.js"
	};
	pool.addResource({
		name: "jquery.sap.global.js.map",
		getPath: () => "jquery.sap.global.js.map",
		buffer: async () => JSON.stringify(originalGlobalSourceMap)
	});
	pool.addResource({
		name: "jquery.sap.global.js",
		getPath: () => "jquery.sap.global.js",
		buffer: async () => `/*!
 * OpenUI5
 * (c) Copyright 2009-2021 SAP SE or an SAP affiliate company.
 * Licensed under the Apache License, Version 2.0 - see LICENSE.txt.
 */
sap.ui.define(["sap/base/util/now","sap/base/util/Version","sap/base/assert","sap/base/Log"],function(s,a,e,i){return s});
${SOURCE_MAPPING_URL}=jquery.sap.global.js.map`
	});

	// No source map for "jquery.sap.xom.js" => Transitive source map will be created
	pool.addResource({
		name: "jquery.sap.xom.js",
		getPath: () => "jquery.sap.xom.js",
		buffer: async () => `/*!
 * OpenUI5
 * (c) Copyright 2009-2021 SAP SE or an SAP affiliate company.
 * Licensed under the Apache License, Version 2.0 - see LICENSE.txt.
 */
sap.ui.define(function() {
	console.log("Test");
});
`
	});

	const bundleDefinition = {
		name: `Component-preload.js`,
		defaultFileTypes: [".js"],
		sections: [{
			mode: "preload",
			name: "preload-section",
			filters: [
				"jquery.sap.global.js",
				"jquery.sap.xom.js"
			]
		}]
	};

	const builder = new Builder(pool);
	const oResult = await builder.createBundle(bundleDefinition, {
		numberOfParts: 1,
		decorateBootstrapModule: true,
		optimize: false
	});
	t.is(oResult.name, "Component-preload.js");
	const expectedContent = `//@ui5-bundle Component-preload.js
/*!
 * OpenUI5
 * (c) Copyright 2009-2021 SAP SE or an SAP affiliate company.
 * Licensed under the Apache License, Version 2.0 - see LICENSE.txt.
 */
sap.ui.predefine("jquery.sap.global", ["sap/base/util/now","sap/base/util/Version","sap/base/assert","sap/base/Log"],function(s,a,e,i){return s});
/*!
 * OpenUI5
 * (c) Copyright 2009-2021 SAP SE or an SAP affiliate company.
 * Licensed under the Apache License, Version 2.0 - see LICENSE.txt.
 */
sap.ui.predefine("jquery.sap.xom", function() {
	console.log("Test");
});
${SOURCE_MAPPING_URL}=Component-preload.js.map
`;
	t.deepEqual(oResult.content, expectedContent, "Correct bundle content");
	t.is(oResult.bundleInfo.name, "Component-preload.js", "bundle info name is correct");
	t.deepEqual(oResult.bundleInfo.size, expectedContent.length, "bundle info size is correct");
	t.deepEqual(oResult.bundleInfo.subModules,
		[
			"jquery.sap.global.js",
			"jquery.sap.xom.js",
		], "bundle info subModules are correct");
	const indexMap = JSON.parse(oResult.sourceMap);
	t.is(indexMap.sections.length, 2, "Bundle index source map contains two sections");
	t.deepEqual(indexMap.sections[0].offset, {
		line: 1,
		column: 0
	}, "Section one has correct offset");

	const expectedSourceMap1 = {
		"version": 3,
		"sources":
		[
			"jquery.sap.global-dbg.js"
		],
		"names":
		[
			"sap",
			"ui",
			"define",
			"now",
			"Version",
			"assert",
			"Log"
		],
		"mappings": "AAAA;;;;;AAYAA,IAAIC,GAAGC,+BAAO,CAEb,oBAAqB,wBAAyB,kBAAmB,gBAC/D,SAASC,EAAKC,EAASC,EAAQC,GACjC,OAAOH",
		"sourceRoot": ""
	};
	t.deepEqual(indexMap.sections[0].map, expectedSourceMap1, "Section one contains correct map");
	t.deepEqual(indexMap.sections[1].offset, {
		line: 7,
		column: 0
	}, "Section two has correct offset");

	const expectedSourceMap2 = { // Transitive source map
		"version": 3,
		"names": [],
		"sources":
		[
			"jquery.sap.xom.js"
		],
		"mappings": "AAAA;AACA;AACA;AACA;AACA;AACA;AACA;AACA;AACA",
		"sourceRoot": ""
	};
	t.deepEqual(indexMap.sections[1].map, expectedSourceMap2, "Section two contains correct map");
});

test("integration: createBundle using predefine calls with inline source maps and a single source", async (t) => {
	const pool = new ResourcePool();

	// jquery.sap.global-dbg.js:
	// /*!
	//  * OpenUI5
	//  * (c) Copyright 2009-2021 SAP SE or an SAP affiliate company.
	//  * Licensed under the Apache License, Version 2.0 - see LICENSE.txt.
	//  */
	// /*global XMLHttpRequest, localStorage, alert, document */
	// /**
	//  * @namespace jQuery
	//  * @public
	//  */
	// sap.ui.define([
	// 	// new sap/base/* modules
	// 	"sap/base/util/now", "sap/base/util/Version", "sap/base/assert", "sap/base/Log"
	// ], function(now, Version, assert, Log) {
	// 	return now;
	// });

	// Source map should be identical to "single source" test above
	pool.addResource({
		name: "jquery.sap.global.js",
		getPath: () => "jquery.sap.global.js",
		buffer: async () => `/*!
 * OpenUI5
 * (c) Copyright 2009-2021 SAP SE or an SAP affiliate company.
 * Licensed under the Apache License, Version 2.0 - see LICENSE.txt.
 */
sap.ui.define(["sap/base/util/now","sap/base/util/Version","sap/base/assert","sap/base/Log"],function(s,a,e,i){return s});
${SOURCE_MAPPING_URL}=data:application/json;charset=utf-8;base64,eyJ2ZXJzaW9uIjozLCJzb3VyY2VzIjpbImpxdWVyeS5zYXAuZ2xvYmFsLWRiZy5qcyJdLCJuYW1lcyI6WyJzYXAiLCJ1aSIsImRlZmluZSIsIm5vdyIsIlZlcnNpb24iLCJhc3NlcnQiLCJMb2ciXSwibWFwcGluZ3MiOiI7Ozs7O0FBWUFBLElBQUlDLEdBQUdDLE9BQU8sQ0FFYixvQkFBcUIsd0JBQXlCLGtCQUFtQixnQkFDL0QsU0FBU0MsRUFBS0MsRUFBU0MsRUFBUUMsR0FDakMsT0FBT0giLCJmaWxlIjoianF1ZXJ5LnNhcC5nbG9iYWwuanMifQ==`
	});

	const bundleDefinition = {
		name: `Component-preload.js`,
		defaultFileTypes: [".js"],
		sections: [{
			mode: "preload",
			name: "preload-section",
			filters: [
				"jquery.sap.global.js"
			]
		}]
	};

	const builder = new Builder(pool);
	const oResult = await builder.createBundle(bundleDefinition, {
		numberOfParts: 1,
		decorateBootstrapModule: true,
		optimize: false
	});
	t.is(oResult.name, "Component-preload.js");
	const expectedContent = `//@ui5-bundle Component-preload.js
/*!
 * OpenUI5
 * (c) Copyright 2009-2021 SAP SE or an SAP affiliate company.
 * Licensed under the Apache License, Version 2.0 - see LICENSE.txt.
 */
sap.ui.predefine("jquery.sap.global", ["sap/base/util/now","sap/base/util/Version","sap/base/assert","sap/base/Log"],function(s,a,e,i){return s});
${SOURCE_MAPPING_URL}=Component-preload.js.map
`;
	t.deepEqual(oResult.content, expectedContent, "Correct bundle content");
	t.is(oResult.bundleInfo.name, "Component-preload.js", "bundle info name is correct");
	t.deepEqual(oResult.bundleInfo.size, expectedContent.length, "bundle info size is correct");
	t.deepEqual(oResult.bundleInfo.subModules,
		[
			"jquery.sap.global.js"
		], "bundle info subModules are correct");
	const indexMap = JSON.parse(oResult.sourceMap);
	t.is(indexMap.sections.length, 1, "Bundle index source map contains one section");
	t.deepEqual(indexMap.sections[0].offset, {
		line: 1,
		column: 0
	}, "Section has correct offset");

	const expectedSourceMap = {
		"version": 3,
		"sources":
		[
			"jquery.sap.global-dbg.js"
		],
		"names":
		[
			"sap",
			"ui",
			"define",
			"now",
			"Version",
			"assert",
			"Log"
		],
		"mappings": "AAAA;;;;;AAYAA,IAAIC,GAAGC,+BAAO,CAEb,oBAAqB,wBAAyB,kBAAmB,gBAC/D,SAASC,EAAKC,EAASC,EAAQC,GACjC,OAAOH",
		"sourceRoot": ""
	};
	t.deepEqual(indexMap.sections[0].map, expectedSourceMap, "Section contains correct map");
});

test("rewriteDefine (without moduleSourceMap)", async (t) => {
	const {rewriteDefine} = __localFunctions__;

	const {moduleContent, moduleSourceMap} = await rewriteDefine({
		moduleName: "my/test/module.js",
		moduleContent: "sap.ui.define([],(()=>1));",
		moduleSourceMap: undefined
	});

	t.is(moduleContent, `sap.ui.predefine("my/test/module", [],(()=>1));`);
	t.is(moduleSourceMap, undefined);
});

test("rewriteDefine (factory with surrounding parentheses)", async (t) => {
	// This test covers a scenario where the factory function is wrapped in surrounding parentheses.
	// These parentheses should get preserved BUT
	// the module name should not be part of them.

	const {rewriteDefine} = __localFunctions__;

	const {moduleContent, moduleSourceMap} = await rewriteDefine({
		moduleName: "my/test/module.js",
		moduleContent: "sap.ui.define((function() { return 42; }));",
		moduleSourceMap: undefined
	});

	t.is(moduleContent, `sap.ui.predefine("my/test/module", (function() { return 42; }));`);
	t.is(moduleSourceMap, undefined);
});

test("rewriteDefine (factory with surrounding parentheses as -dbg module)", async (t) => {
	const {rewriteDefine} = __localFunctions__;

	const {moduleContent, moduleSourceMap} = await rewriteDefine({
		moduleName: "my/test/module-dbg.js",
		moduleContent: "sap.ui.define((function() { return 42; }));",
		moduleSourceMap: undefined
	});

	t.is(moduleContent, `sap.ui.predefine("my/test/module-dbg", (function() { return 42; }));`);
	t.is(moduleSourceMap, undefined);
});

test("rewriteDefine (factory with surrounding parentheses and dependency array)", async (t) => {
	const {rewriteDefine} = __localFunctions__;

	const {moduleContent, moduleSourceMap} = await rewriteDefine({
		moduleName: "my/test/module.js",
		moduleContent: "sap.ui.define(([\"my/test/dependency\"]), function(dependency) { return dependency; });",
		moduleSourceMap: undefined
	});

	t.is(moduleContent,
		`sap.ui.predefine("my/test/module", (["my/test/dependency"]), function(dependency) { return dependency; });`);
	t.is(moduleSourceMap, undefined);
});

test("rewriteDefine (factory with surrounding parentheses and extra comment with another parenthesis)", async (t) => {
	const {rewriteDefine} = __localFunctions__;

	const {moduleContent, moduleSourceMap} = await rewriteDefine({
		moduleName: "my/test/module.js",
		moduleContent: "sap.ui.define /* comment containing '(' */ ((function() { return 42; }));",
		moduleSourceMap: undefined
	});

	t.is(moduleContent,
		`sap.ui.predefine /* comment containing '(' */ ("my/test/module", (function() { return 42; }));`);
	t.is(moduleSourceMap, undefined);
});

test("rewriteDefine (with moduleSourceMap)", async (t) => {
	const {rewriteDefine} = __localFunctions__;
	const {encode: encodeMappings, decode: decodeMappings} = await import("@jridgewell/sourcemap-codec");

	const inputMappings = [
		[
			[
				0, 0, 0, 0, 0
			],
			[
				4, 0, 0, 4, 1
			],
			[
				7, 0, 0, 7, 2
			],
			[
				14, 0, 0, 14
			],
			[
				18, 0, 0, 18
			],
			[
				22, 0, 1, 8
			]
		]
	];

	const {moduleContent, moduleSourceMap} = await rewriteDefine({
		moduleName: "my/test/module.js",
		moduleContent: "sap.ui.define([],(()=>1));",
		moduleSourceMap: {
			"version": 3,
			"file": "module.js",
			"sources": ["my/test/module-dbg.js"],
			"names": ["sap", "ui", "define"],
			"mappings": encodeMappings(inputMappings)
		}
	});

	const expectedMappings = JSON.parse(JSON.stringify(inputMappings));
	const expectedColumnDiff = `"my/test/module", `.length + "pre".length;
	expectedMappings[0][3][0] += expectedColumnDiff;
	expectedMappings[0][4][0] += expectedColumnDiff;
	expectedMappings[0][5][0] += expectedColumnDiff;

	t.is(moduleContent, `sap.ui.predefine("my/test/module", [],(()=>1));`);
	t.deepEqual(decodeMappings(moduleSourceMap.mappings), expectedMappings);
	t.deepEqual(moduleSourceMap, {
		"version": 3,
		"sources": ["my/test/module-dbg.js"],
		"names": ["sap", "ui", "define"],
		"mappings": encodeMappings(expectedMappings)
	});
});

test("rewriteDefine (with empty moduleSourceMap)", async (t) => {
	const {rewriteDefine} = __localFunctions__;
	const {encode: encodeMappings, decode: decodeMappings} = await import("@jridgewell/sourcemap-codec");

	const inputMappings = [
		[
			[
				0, 0, 0, 0
			]
		]
	];

	const {moduleContent, moduleSourceMap} = await rewriteDefine({
		moduleName: "my/test/module.js",
		moduleContent: `sap
.ui.define([], () => {
	return 1;
});`,
		moduleSourceMap: {
			"version": 3,
			"names": [],
			"sources": ["my/test/module.js"],
			"mappings": encodeMappings(inputMappings)
		}
	});

	const expectedMappings = JSON.parse(JSON.stringify(inputMappings));

	t.is(moduleContent, `sap
.ui.predefine("my/test/module", [], () => {
	return 1;
});`);
	t.deepEqual(decodeMappings(moduleSourceMap.mappings), expectedMappings);
	t.deepEqual(moduleSourceMap, {
		"version": 3,
		"names": [],
		"sources": ["my/test/module.js"],
		"mappings": encodeMappings(expectedMappings)
	});
});

test("rewriteDefine (with same module name)", async (t) => {
	const {rewriteDefine} = __localFunctions__;

	const {moduleContent, moduleSourceMap} = await rewriteDefine({
		moduleName: "my/test/module.js",
		moduleContent: "sap.ui.define(\"my/test/module\", [],(()=>1));",
		moduleSourceMap: undefined
	});

	t.is(moduleContent, `sap.ui.predefine("my/test/module", [],(()=>1));`);
	t.is(moduleSourceMap, undefined);
});

test("rewriteDefine (with other module name)", async (t) => {
	const {rewriteDefine} = __localFunctions__;

	const {moduleContent, moduleSourceMap} = await rewriteDefine({
		moduleName: "my/test/module1.js",
		moduleContent: "sap.ui.define(\"my/test/module\", [],(()=>1));",
		moduleSourceMap: undefined
	});

	t.is(moduleContent, `sap.ui.predefine("my/test/module", [],(()=>1));`);
	t.is(moduleSourceMap, undefined);
});

test("rewriteDefine (with same module name as template literal)", async (t) => {
	const {rewriteDefine} = __localFunctions__;

	const {moduleContent, moduleSourceMap} = await rewriteDefine({
		moduleName: "my/test/module.js",
		moduleContent: "sap.ui.define(`my/test/module`, [],(()=>1));",
		moduleSourceMap: undefined
	});

	t.is(moduleContent, "sap.ui.predefine(`my/test/module`, [],(()=>1));");
	t.is(moduleSourceMap, undefined);
});

test("rewriteDefine (with other module name as template literal)", async (t) => {
	const {rewriteDefine} = __localFunctions__;

	const {moduleContent, moduleSourceMap} = await rewriteDefine({
		moduleName: "my/test/module1.js",
		moduleContent: "sap.ui.define(`my/test/module`, [],(()=>1));",
		moduleSourceMap: undefined
	});

	t.is(moduleContent, "sap.ui.predefine(`my/test/module`, [],(()=>1));");
	t.is(moduleSourceMap, undefined);
});

test("rewriteDefine (with ESM content)", async (t) => {
	const {rewriteDefine} = __localFunctions__;

	const result = await rewriteDefine({
		moduleName: "my/test/esm-module.js",
		moduleContent: `import foo from "./foo.js"; export default foo;`,
		moduleSourceMap: undefined
	});

	t.is(result, null, "rewriteDefine should return null for ESM content that can't be parsed");
});

test("getSourceMapForModule: Source map resource named after module resource (no sourceMappingURL)", async (t) => {
	const originalSourceMap = {
		"version": 3,
		"sources":
		[
			"module-dbg.js"
		],
		"names":
		[
		],
		"mappings": "XXXX",
		"file": "module.js"
	};
	const pool = new ResourcePool();
	pool.addResource({
		name: "my/test/module.js.map",
		getPath: () => "my/test/module.js.map",
		string: function() {
			return this.buffer();
		},
		buffer: async () => JSON.stringify(originalSourceMap)
	});

	const builder = new Builder(pool);
	const {moduleContent, moduleSourceMap} = await builder.getSourceMapForModule({
		moduleName: "my/test/module",
		resourcePath: "/resources/my/test/module.js",
		moduleContent: `// Some content
`
	});

	t.is(moduleContent, "// Some content\n", "Source map URL has been removed from module content");
	t.deepEqual(moduleSourceMap, originalSourceMap, "Correct source map retrieved via relative URL");
});
test("getSourceMapForModule: No source map available for debug variant", async (t) => {
	const originalSourceMap = {
		"version": 3,
		"sources":
		[
			"module-dbg.js"
		],
		"names":
		[
		],
		"mappings": "XXXX",
		"file": "module.js"
	};
	const pool = new ResourcePool();
	pool.addResource({
		name: "my/test/module.js.map",
		getPath: () => "my/test/module.js.map",
		string: function() {
			return this.buffer();
		},
		buffer: async () => JSON.stringify(originalSourceMap)
	});

	const builder = new Builder(pool);
	const {moduleContent, moduleSourceMap} = await builder.getSourceMapForModule({
		moduleName: "my/test/module",
		resourcePath: "/resources/my/test/module-dbg.js",
		moduleContent: `// Some content
`
	});

	t.is(moduleContent, "// Some content\n", "Source map URL has been removed from module content");
	t.deepEqual(moduleSourceMap, {
		mappings: "AAAA;AACA",
		names: [],
		sources: [
			"module-dbg.js",
		],
		version: 3,
	}, "Expected transitive source map has been generated");
});

test("getSourceMapForModule: Relative URL", async (t) => {
	const originalSourceMap = {
		"version": 3,
		"sources":
		[
			"module-dbg.js"
		],
		"names":
		[
		],
		"mappings": "XXXX",
		"file": "module.js"
	};
	const pool = new ResourcePool();
	pool.addResource({
		name: "my/test/module.js.map",
		getPath: () => "my/test/module.js.map",
		string: function() {
			return this.buffer();
		},
		buffer: async () => JSON.stringify(originalSourceMap)
	});

	const builder = new Builder(pool);
	const {moduleContent, moduleSourceMap} = await builder.getSourceMapForModule({
		moduleName: "my/test/module",
		resourcePath: "/resources/my/test/module.js",
		moduleContent: `// Some content
${SOURCE_MAPPING_URL}=module.js.map`
	});

	t.is(moduleContent, "// Some content\n", "Source map URL has been removed from module content");
	t.deepEqual(moduleSourceMap, originalSourceMap, "Correct source map retrieved via relative URL");
});

test("getSourceMapForModule: Relative URL to resource that cannot be found", async (t) => {
	const pool = new ResourcePool();

	const builder = new Builder(pool);
	const {moduleContent, moduleSourceMap} = await builder.getSourceMapForModule({
		moduleName: "my/test/module",
		resourcePath: "/resources/my/test/module.js",
		moduleContent: `// Some content
${SOURCE_MAPPING_URL}=module.js.map`
	});

	t.is(moduleContent, "// Some content\n", "Source map URL has been removed from module content");
	t.deepEqual(moduleSourceMap, {
		mappings: "AAAA;AACA",
		names: [],
		sources: [
			"module.js",
		],
		version: 3,
	}, "Expected transitive source map has been generated");
});

test("getSourceMapForModule: Full URL (not supported)", async (t) => {
	const pool = new ResourcePool();
	const builder = new Builder(pool);
	const {moduleContent, moduleSourceMap} = await builder.getSourceMapForModule({
		moduleName: "my/test/module",
		resourcePath: "/resources/my/test/module.js",
		moduleContent: `// Some content
${SOURCE_MAPPING_URL}=https://ui5.sap.com/resources/my/test/module.js.map`
	});

	t.is(moduleContent, "// Some content\n", "Source map URL has been removed from module content");
	t.deepEqual(moduleSourceMap, {
		mappings: "AAAA;AACA",
		names: [],
		sources: [
			"module.js",
		],
		version: 3,
	}, "Expected transitive source map has been generated");
});

test("getSourceMapForModule: Absolute URL (not supported)", async (t) => {
	const pool = new ResourcePool();
	const builder = new Builder(pool);
	const {moduleContent, moduleSourceMap} = await builder.getSourceMapForModule({
		moduleName: "my/test/module",
		resourcePath: "/resources/my/test/module.js",
		moduleContent: `// Some content
${SOURCE_MAPPING_URL}=/resources/my/test/module.js.map`
	});

	t.is(moduleContent, "// Some content\n", "Source map URL has been removed from module content");
	t.deepEqual(moduleSourceMap, {
		mappings: "AAAA;AACA",
		names: [],
		sources: [
			"module.js",
		],
		version: 3,
	}, "Expected transitive source map has been generated");
});

test("getSourceMapForModule: Data URI", async (t) => {
	const pool = new ResourcePool();
	const builder = new Builder(pool);
	const originalSourceMap = {
		"version": 3,
		"sources":
		[
			"module-dbg.js"
		],
		"names":
		[
		],
		"mappings": "XXXX",
		"file": "module.js"
	};
	const encodedSourceMap = Buffer.from(JSON.stringify(originalSourceMap)).toString("base64");
	const {moduleContent, moduleSourceMap} = await builder.getSourceMapForModule({
		moduleName: "my/test/module",
		resourcePath: "/resources/my/test/module.js",
		moduleContent: `// Some content
${SOURCE_MAPPING_URL}=data:application/json;charset=utf-8;base64,${encodedSourceMap}`
	});

	t.is(moduleContent, "// Some content\n", "Source map URL has been removed from module content");
	t.deepEqual(moduleSourceMap, originalSourceMap, "Encoded source map has been parsed correctly");
});

test("getSourceMapForModule: Data URI with incorrect encoding", async (t) => {
	const pool = new ResourcePool();
	const builder = new Builder(pool);
	const {moduleContent, moduleSourceMap} = await builder.getSourceMapForModule({
		moduleName: "my/test/module",
		resourcePath: "/resources/my/test/module.js",
		moduleContent: `// Some content
${SOURCE_MAPPING_URL}=data:application/pony;charset=utf-8;base64,AAAA`
	});

	t.is(moduleContent, "// Some content\n", "Source map URL has been removed from module content");
	t.deepEqual(moduleSourceMap, {
		mappings: "AAAA;AACA",
		names: [],
		sources: [
			"module.js",
		],
		version: 3,
	}, "Expected transitive source map has been generated");
});

test("getSourceMapForModule: Data URI with malformed JSON reports inline origin in error", async (t) => {
	const pool = new ResourcePool();
	const builder = new Builder(pool);
	await t.throwsAsync(
		builder.getSourceMapForModule({
			moduleName: "my/test/module",
			resourcePath: "/resources/my/test/module.js",
			moduleContent: `// Some content
${SOURCE_MAPPING_URL}=data:application/json;charset=utf-8;base64,${Buffer.from("not json").toString("base64")}`
		}),
		{
			instanceOf: SyntaxError,
			message: /my\/test\/module \(inline source map\)/
		},
		"Error message references the inline source map origin"
	);
});

test("getSourceMapForModule: Relative URL with malformed JSON reports resolved path in error", async (t) => {
	const pool = new ResourcePool();
	pool.addResource({
		name: "my/test/module.js.map",
		getPath: () => "my/test/module.js.map",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "not json"
	});
	const builder = new Builder(pool);
	await t.throwsAsync(
		builder.getSourceMapForModule({
			moduleName: "my/test/module",
			resourcePath: "/resources/my/test/module.js",
			moduleContent: `// Some content
${SOURCE_MAPPING_URL}=module.js.map`
		}),
		{
			instanceOf: SyntaxError,
			message: /my\/test\/module\.js\.map/
		},
		"Error message references the resolved source map file path"
	);
});

test("getSourceMapForModule: Fallback file with malformed JSON reports candidate path in error", async (t) => {
	const pool = new ResourcePool();
	pool.addResource({
		name: "my/test/module.js.map",
		getPath: () => "my/test/module.js.map",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "not json"
	});
	const builder = new Builder(pool);
	await t.throwsAsync(
		builder.getSourceMapForModule({
			moduleName: "my/test/module",
			resourcePath: "/resources/my/test/module.js",
			moduleContent: "// Some content\n"
		}),
		{
			instanceOf: SyntaxError,
			message: /my\/test\/module\.js\.map/
		},
		"Error message references the fallback source map candidate path"
	);
});

test("createTransientSourceMap: includeContent=false", (t) => {
	const {createTransientSourceMap} = __localFunctions__;

	const res = createTransientSourceMap({
		moduleName: "my/test/module.js",
		moduleContent: `Some content
With
Multiple
Lines`,
		includeContent: false
	});
	t.deepEqual(res, {
		"version": 3,
		"names": [],
		"sources": ["my/test/module.js"],
		"mappings": "AAAA;AACA;AACA;AACA"
	}, "Expected source map has been created");
});

test("createTransientSourceMap: includeContent=true", (t) => {
	const {createTransientSourceMap} = __localFunctions__;

	const moduleContent = `Some content
With
Multiple
Lines`;
	const res = createTransientSourceMap({
		moduleName: "my/test/module.js",
		moduleContent,
		includeContent: true
	});
	t.deepEqual(res, {
		version: 3,
		names: [],
		sources: ["my/test/module.js"],
		mappings: "AAAA;AACA;AACA;AACA",
		sourcesContent: [moduleContent]
	}, "Expected source map has been created");
});

test("integration: ES2023 Support", async (t) => {
	const pool = new ResourcePool();
	pool.addResource({
		name: "myModule.js",
		getPath: () => "myModule.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => `#!/usr/bin/env node
sap.ui.define([], function(){return {};});`
	});
	pool.addResource({
		name: "myRawModule.js",
		getPath: () => "myRawModule.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => `#!/usr/bin/env node
(function(){const mine = {};}());`
	});

	const bundleDefinition = {
		name: `Component-preload.js`,
		defaultFileTypes: [".js"],
		sections: [{
			mode: "preload",
			name: "preload-section",
			filters: ["myModule.js"]
		}, {
			declareRawModules: undefined,
			mode: "raw",
			filters: ["myRawModule.js"],
			sort: undefined
		}]
	};

	const builder = new Builder(pool);
	const oResult = await builder.createBundle(bundleDefinition, {numberOfParts: 1, decorateBootstrapModule: true});
	t.is(oResult.name, "Component-preload.js");
	const expectedContent = `//@ui5-bundle Component-preload.js

sap.ui.predefine("myModule", [], function(){return {};});
//@ui5-bundle-raw-include myRawModule.js

(function(){const mine = {};}());
${SOURCE_MAPPING_URL}=Component-preload.js.map
`;
	t.deepEqual(oResult.content, expectedContent, "EVOBundleFormat should contain: " +
		" preload part from myModule.js and" +
		" raw part from myRawModule.js");
	t.is(oResult.bundleInfo.name, "Component-preload.js", "bundle info name is correct");
	t.deepEqual(oResult.bundleInfo.size, expectedContent.length, "bundle info size is correct");
	t.deepEqual(oResult.bundleInfo.subModules, ["myModule.js", "myRawModule.js"],
		"bundle info subModules are correct");
});

test("integration: createBundle raw section with deterministic ordering", async (t) => {
	const pool = new ResourcePool();
	pool.addResource({
		name: "raw-module1.js",
		getPath: () => "raw-module1.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "// raw-module1"
	});
	pool.addResource({
		name: "raw-module2.js",
		getPath: () => "raw-module2.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "// raw-module2"
	});
	pool.addResource({
		name: "raw-dependency.js",
		getPath: () => "raw-dependency.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "// raw-dependency"
	});
	await pool.addResource({
		name: "a.library",
		getPath: () => "a.library",
		string: function() {
			return this.buffer();
		},
		buffer: async () => `<?xml version="1.0" encoding="UTF-8" ?>
<library xmlns="http://www.sap.com/sap.ui.library.xsd" >
	<appData>
		<packaging xmlns="http://www.sap.com/ui5/buildext/packaging" version="2.0" >
			<module-infos>
				<raw-module name="raw-module1.js" depends="raw-dependency.js" />
				<raw-module name="raw-module2.js" depends="raw-dependency.js" />
				<raw-module name="raw-dependency.js" />
			</module-infos>
		</packaging>
	</appData>
</library>`
	});

	const bundleDefinition = {
		name: `bundle.js`,
		defaultFileTypes: [".js"],
		sections: [{
			mode: "raw",
			filters: ["raw-module2.js", "raw-module1.js", "raw-dependency.js"],
			sort: true
		}]
	};

	const builder = new Builder(pool);
	const oResult = await builder.createBundle(bundleDefinition, {numberOfParts: 1, decorateBootstrapModule: false});
	t.is(oResult.name, "bundle.js");
	const expectedContent = `//@ui5-bundle bundle.js
//@ui5-bundle-raw-include raw-dependency.js
// raw-dependency
//@ui5-bundle-raw-include raw-module2.js
// raw-module2
//@ui5-bundle-raw-include raw-module1.js
// raw-module1
${SOURCE_MAPPING_URL}=bundle.js.map
`;
	t.deepEqual(oResult.content, expectedContent,
		"Raw modules should be ordered deterministically: " +
		"dependency first, then remaining modules in filter definition order");
	t.deepEqual(oResult.bundleInfo.subModules,
		["raw-dependency.js", "raw-module2.js", "raw-module1.js"],
		"bundle info subModules reflect the deterministic order");
});

test("integration: createBundle raw section with deterministic ordering (glob filters)", async (t) => {
	const pool = new ResourcePool();
	pool.addResource({
		name: "vendor/mod-a.js",
		getPath: () => "vendor/mod-a.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "// mod-a"
	});
	pool.addResource({
		name: "vendor/mod-b.js",
		getPath: () => "vendor/mod-b.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "// mod-b"
	});
	pool.addResource({
		name: "vendor/dep.js",
		getPath: () => "vendor/dep.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "// dep"
	});
	await pool.addResource({
		name: "a.library",
		getPath: () => "a.library",
		string: function() {
			return this.buffer();
		},
		buffer: async () => `<?xml version="1.0" encoding="UTF-8" ?>
<library xmlns="http://www.sap.com/sap.ui.library.xsd" >
	<appData>
		<packaging xmlns="http://www.sap.com/ui5/buildext/packaging" version="2.0" >
			<module-infos>
				<raw-module name="vendor/mod-a.js" depends="vendor/dep.js" />
				<raw-module name="vendor/mod-b.js" depends="vendor/dep.js" />
				<raw-module name="vendor/dep.js" />
			</module-infos>
		</packaging>
	</appData>
</library>`
	});

	const bundleDefinition = {
		name: `bundle.js`,
		defaultFileTypes: [".js"],
		sections: [{
			mode: "raw",
			filters: ["vendor/mod-b.js", "vendor/*"],
			sort: true
		}]
	};

	const builder = new Builder(pool);
	const oResult = await builder.createBundle(bundleDefinition, {numberOfParts: 1, decorateBootstrapModule: false});
	t.is(oResult.name, "bundle.js");
	const expectedContent = `//@ui5-bundle bundle.js
//@ui5-bundle-raw-include vendor/dep.js
// dep
//@ui5-bundle-raw-include vendor/mod-b.js
// mod-b
//@ui5-bundle-raw-include vendor/mod-a.js
// mod-a
${SOURCE_MAPPING_URL}=bundle.js.map
`;
	t.deepEqual(oResult.content, expectedContent,
		"Raw modules should be ordered deterministically with glob filters: " +
		"dependency first, then mod-b (explicit filter, index 0) before mod-a (glob match, index 1)");
	t.deepEqual(oResult.bundleInfo.subModules,
		["vendor/dep.js", "vendor/mod-b.js", "vendor/mod-a.js"],
		"bundle info subModules reflect the deterministic order");
});

test.serial("getEffectiveUi5MajorVersion without cache", async (t) => {
	const pool = new ResourcePool();
	pool.addResource({
		name: "ui5loader.js",
		getPath: () => "ui5loader.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "(function(__global) {sap.ui.require = function(){};}(window));"
	});
	pool.addResource({
		name: "sap/ui/core/Core.js",
		getPath: () => "sap/ui/core/Core.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "sap.ui.define([],function(){return {};});"
	});

	const bundleDefinition = {
		name: `bootstrap.js`,
		defaultFileTypes: [".js"],
		sections: [{
			mode: "raw",
			filters: ["ui5loader.js"],
			declareRawModules: undefined,
			sort: undefined
		}, {
			mode: "preload",
			filters: ["sap/ui/core/Core.js"],
			resolve: true
		}, {
			mode: "require",
			filters: ["sap/ui/core/Core.js"],
			async: false
		}]
	};

	// UI5 sap.ui.core version not defined
	const builder = new Builder(pool);
	const getEffectiveUi5MajorVersionSpy = sinon.spy(builder, "getEffectiveUi5MajorVersion");

	t.is(builder.targetUi5CoreVersionMajor, undefined, "Target UI5 major version is set to undefined");
	await builder.createBundle(bundleDefinition, {
		numberOfParts: 1,
		decorateBootstrapModule: true,
		addTryCatchRestartWrapper: true,
		optimize: true
	});
	t.is(getEffectiveUi5MajorVersionSpy.callCount, 1, "getEffectiveUi5MajorVersion has been called once");
	t.is(getEffectiveUi5MajorVersionSpy.getCall(0).returnValue, null, "UI5 Major Version can not correctly determined");

	// UI5 sap.ui.core 1.X
	const builderUI5v1 = new Builder(pool, "1.120.0");
	const getEffectiveUi5MajorVersionUI5v1Spy = sinon.spy(builderUI5v1, "getEffectiveUi5MajorVersion");

	t.is(builderUI5v1.targetUi5CoreVersionMajor, undefined, "Target UI5 major version is set to undefined");
	await builderUI5v1.createBundle(bundleDefinition, {
		numberOfParts: 1,
		decorateBootstrapModule: true,
		addTryCatchRestartWrapper: true,
		optimize: true
	});
	t.is(getEffectiveUi5MajorVersionUI5v1Spy.callCount, 1, "getEffectiveUi5MajorVersion has been called once");
	t.is(getEffectiveUi5MajorVersionUI5v1Spy.getCall(0).returnValue, 1, "UI5 Major Version correctly determined");

	// UI5 sap.ui.core 2.X
	const builderUI5v2 = new Builder(pool, "2.0.0");
	const getEffectiveUi5MajorVersionUI5v2Spy = sinon.spy(builderUI5v2, "getEffectiveUi5MajorVersion");
	t.is(builderUI5v2.targetUi5CoreVersionMajor, undefined, "Target UI5 major version is set to undefined");

	await t.throwsAsync(builderUI5v2.createBundle(bundleDefinition, {
		numberOfParts: 1,
		decorateBootstrapModule: true,
		addTryCatchRestartWrapper: true,
		optimize: true
	}));
	t.is(getEffectiveUi5MajorVersionUI5v2Spy.callCount, 1, "getEffectiveUi5MajorVersion has been called once");
	t.is(getEffectiveUi5MajorVersionUI5v2Spy.getCall(0).returnValue, 2, "UI5 Major Version correctly determined");

	// UI5 sap.ui.core 1.X-legacy-free
	const builderUI5legacyFree = new Builder(pool, "1.0.0-legacy-free");
	const getEffectiveUi5MajorVersionUI5legacyFreeSpy = sinon.spy(builderUI5legacyFree, "getEffectiveUi5MajorVersion");
	t.is(builderUI5legacyFree.targetUi5CoreVersionMajor, undefined, "Target UI5 major version is set to undefined");

	await t.throwsAsync(builderUI5legacyFree.createBundle(bundleDefinition, {
		numberOfParts: 1,
		decorateBootstrapModule: true,
		addTryCatchRestartWrapper: true,
		optimize: true
	}));
	t.is(getEffectiveUi5MajorVersionUI5legacyFreeSpy.callCount, 1, "getEffectiveUi5MajorVersion has been called once");
	t.is(getEffectiveUi5MajorVersionUI5legacyFreeSpy.getCall(0).returnValue, 2, "UI5 Major Version correctly determined");

	// UI5 sap.ui.core 1.X-legacy-free-SNAPSHOT
	const builderUI5legacyFreeSnapshot = new Builder(pool, "1.0.0-legacy-free-SNAPSHOT");
	const getEffectiveUi5MajorVersionUI5legacyFreeSnapshotSpy = sinon.spy(builderUI5legacyFreeSnapshot, "getEffectiveUi5MajorVersion");
	t.is(builderUI5legacyFreeSnapshot.targetUi5CoreVersionMajor, undefined, "Target UI5 major version is set to undefined");

	await t.throwsAsync(builderUI5legacyFreeSnapshot.createBundle(bundleDefinition, {
		numberOfParts: 1,
		decorateBootstrapModule: true,
		addTryCatchRestartWrapper: true,
		optimize: true
	}));
	t.is(getEffectiveUi5MajorVersionUI5legacyFreeSnapshotSpy.callCount, 1, "getEffectiveUi5MajorVersion has been called once");
	t.is(getEffectiveUi5MajorVersionUI5legacyFreeSnapshotSpy.getCall(0).returnValue, 2, "UI5 Major Version correctly determined");
});

test.serial("getEffectiveUi5MajorVersion with cache", async (t) => {
	const pool = new ResourcePool();
	pool.addResource({
		name: "ui5loader.js",
		getPath: () => "ui5loader.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "(function(__global) {sap.ui.require = function(){};}(window));"
	});
	pool.addResource({
		name: "sap/ui/core/Core.js",
		getPath: () => "sap/ui/core/Core.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => "sap.ui.define([],function(){return {};});"
	});

	const mySemverParseSpy = sinon.spy(semver, "parse");

	const bundleDefinitionUsingCache = {
		name: `bootstrap.js`,
		defaultFileTypes: [".js"],
		sections: [{
			mode: "raw",
			filters: ["ui5loader.js"],
			declareRawModules: undefined,
			sort: undefined
		}, {
			mode: "preload",
			filters: ["sap/ui/core/Core.js"],
			resolve: true
		}, {
			mode: "require",
			filters: ["sap/ui/core/Core.js"],
		}, {
			mode: "require",
			filters: ["sap/ui/core/Core.js"]
		}]
	};

	// UI5 sap.ui.core 2.X using cache at the second call
	const builderUI5v2WithCache = new Builder(pool, "2.0.0");
	const getEffectiveUi5MajorVersionUI5v2WithCacheSpy = sinon.spy(builderUI5v2WithCache, "getEffectiveUi5MajorVersion");
	t.is(builderUI5v2WithCache.targetUi5CoreVersionMajor, undefined, "Target UI5 major version is set to undefined");

	await builderUI5v2WithCache.createBundle(bundleDefinitionUsingCache, {
		numberOfParts: 1,
		decorateBootstrapModule: true,
		addTryCatchRestartWrapper: true,
		optimize: true
	});
	t.is(getEffectiveUi5MajorVersionUI5v2WithCacheSpy.callCount, 2, "getEffectiveUi5MajorVersion has been called twice");
	t.is(getEffectiveUi5MajorVersionUI5v2WithCacheSpy.getCall(0).returnValue, 2, "UI5 Major Version correctly determined");
	t.is(getEffectiveUi5MajorVersionUI5v2WithCacheSpy.getCall(1).returnValue, 2, "UI5 Major Version correctly determined");
	t.is(mySemverParseSpy.callCount, 1, "semver.parse has been called only once");
});

test.serial("integration: createBundle with ESM module in preload section", async (t) => {
	const {BuilderWithStub, errorLogStub} = t.context;
	const pool = new ResourcePool();

	pool.addResource({
		name: "my/app/thirdparty/esm-module.js",
		getPath: () => "my/app/thirdparty/esm-module.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => `import foo from "./foo.js"; export default foo;`
	});

	const bundleDefinition = {
		name: `esm-bundle.js`,
		defaultFileTypes: [".js"],
		sections: [{
			mode: "preload",
			name: "preload-section",
			filters: [
				"my/app/thirdparty/esm-module.js"
			]
		}]
	};

	const builder = new BuilderWithStub(pool);
	const oResult = await builder.createBundle(bundleDefinition, {
		numberOfParts: 1,
		decorateBootstrapModule: true
	});

	t.is(oResult.name, "esm-bundle.js");
	t.truthy(oResult.content, "Bundle should be created");

	// ESM module should not appear in the bundle content at all
	t.false(oResult.content.includes("undefined"),
		"Bundle should not contain 'undefined' string from ESM module");
	t.false(oResult.content.includes("import foo"),
		"Bundle should not contain ESM import statement");
	t.false(oResult.content.includes("export default"),
		"Bundle should not contain ESM export statement");
	t.false(oResult.content.includes("esm-module"),
		"Bundle should not contain ESM module name in preload content");

	// ESM module should not be in bundleInfo subModules
	t.false(oResult.bundleInfo.subModules.includes("my/app/thirdparty/esm-module.js"),
		"ESM module should not be listed as subModule in bundleInfo");

	// An error should be logged about ESM not being supported
	t.true(errorLogStub.callCount >= 1,
		"log.error should be called for ESM module");
	t.true(
		errorLogStub.getCalls().some((call) =>
			call.args[0].includes("my/app/thirdparty/esm-module.js") &&
			call.args[0].includes("ECMAScript Module (ESM)")
		),
		"log.error should mention the ESM module name and that it's an ESM module"
	);
});

test.serial("integration: createBundle with ESM module in raw section", async (t) => {
	const {BuilderWithStub, errorLogStub} = t.context;
	const pool = new ResourcePool();

	pool.addResource({
		name: "my/app/thirdparty/esm-module.js",
		getPath: () => "my/app/thirdparty/esm-module.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => `import foo from "./foo.js"; export default foo;`
	});

	const bundleDefinition = {
		name: `esm-raw-bundle.js`,
		defaultFileTypes: [".js"],
		sections: [{
			mode: "raw",
			filters: [
				"my/app/thirdparty/esm-module.js"
			]
		}]
	};

	const builder = new BuilderWithStub(pool);
	const oResult = await builder.createBundle(bundleDefinition, {
		numberOfParts: 1,
		decorateBootstrapModule: false
	});

	t.is(oResult.name, "esm-raw-bundle.js");
	t.truthy(oResult.content, "Bundle should be created");

	// ESM module should not appear in the bundle content
	t.false(oResult.content.includes("import foo"),
		"Bundle should not contain ESM import statement");
	t.false(oResult.content.includes("export default"),
		"Bundle should not contain ESM export statement");

	// An error should be logged
	t.true(errorLogStub.callCount >= 1,
		"log.error should be called for ESM module in raw section");
	t.true(
		errorLogStub.getCalls().some((call) =>
			call.args[0].includes("my/app/thirdparty/esm-module.js") &&
			call.args[0].includes("ECMAScript Module (ESM)")
		),
		"log.error should mention the ESM module name"
	);
});

test.serial("integration: createBundle with ESM module in require section", async (t) => {
	const {BuilderWithStub, errorLogStub} = t.context;
	const pool = new ResourcePool();

	pool.addResource({
		name: "my/app/thirdparty/esm-module.js",
		getPath: () => "my/app/thirdparty/esm-module.js",
		string: function() {
			return this.buffer();
		},
		buffer: async () => `import foo from "./foo.js"; export default foo;`
	});

	const bundleDefinition = {
		name: `esm-require-bundle.js`,
		defaultFileTypes: [".js"],
		sections: [{
			mode: "require",
			filters: [
				"my/app/thirdparty/esm-module.js"
			]
		}]
	};

	const builder = new BuilderWithStub(pool);
	const oResult = await builder.createBundle(bundleDefinition, {
		numberOfParts: 1,
		decorateBootstrapModule: false
	});

	t.is(oResult.name, "esm-require-bundle.js");
	t.truthy(oResult.content, "Bundle should be created");

	// ESM module should not appear in require calls
	t.false(oResult.content.includes("esm-module"),
		"Bundle should not contain require call for ESM module");

	// An error should be logged
	t.true(errorLogStub.callCount >= 1,
		"log.error should be called for ESM module in require section");
	t.true(
		errorLogStub.getCalls().some((call) =>
			call.args[0].includes("my/app/thirdparty/esm-module.js") &&
			call.args[0].includes("ECMAScript Module (ESM)")
		),
		"log.error should mention the ESM module name"
	);
});
