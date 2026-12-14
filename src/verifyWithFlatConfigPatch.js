const getSettings = require("./settings").getSettings
const getFileMode = require("./getFileMode")
const extract = require("./extract")
const { verifyWithSharedScopes } = require("./verifyWithSharedScopes")
const { remapMessages } = require("./remapMessages")
const pluginReference = require("./pluginReference")

const PREPARE_RULE_NAME = "__eslint-plugin-html-prepare"
const PREPARE_PLUGIN_NAME = "__eslint-plugin-html-prepare"
const PREPARE_RULE_ID = `${PREPARE_PLUGIN_NAME}/${PREPARE_RULE_NAME}`

module.exports = { createVerifyWithFlatConfigPatch }

function createVerifyWithFlatConfigPatch(eslintModule, verifyWithFlatConfig) {
  return function (textOrSourceCode, providedConfig, providedOptions) {
    const callOriginalVerify = (
      config = providedConfig,
      options = providedOptions
    ) => verifyWithFlatConfig.call(this, textOrSourceCode, config, options)

    if (!Object.values(providedConfig.plugins).includes(pluginReference)) {
      return callOriginalVerify()
    }

    const pluginSettings = getSettings(providedConfig.settings || {})
    const mode = getFileMode(pluginSettings, providedOptions.filename)

    if (!mode) {
      return callOriginalVerify()
    }

    const [messages, scriptConfig, scriptOptions] = verifyExternalHtmlPlugin(
      eslintModule,
      providedConfig,
      providedOptions,
      callOriginalVerify
    )

    const extractResult = extract(
      textOrSourceCode,
      mode === "xml",
      pluginSettings
    )

    if (pluginSettings.reportBadIndent) {
      messages.push(
        ...extractResult.badIndentationLines.map((line) => ({
          message: "Bad line indentation.",
          line,
          column: 1,
          ruleId: "(html plugin)",
          severity: pluginSettings.reportBadIndent,
        }))
      )
    }

    // Save code parts parsed source code so we don't have to parse it twice
    const sourceCodes = new WeakMap()
    const verifyCodePart = (codePart, { prepare, ignoreRules } = {}) => {
      const preparePlugin = {
        rules: {
          [PREPARE_RULE_NAME]: {
            create(context) {
              sourceCodes.set(
                codePart,
                context.sourceCode || context.getSourceCode()
              )
              return {
                Program(program) {
                  if (prepare) {
                    prepare(context, program)
                  }
                },
              }
            },
          },
        },
      }

      const localMessages = verifyWithFlatConfig.call(
        this,
        sourceCodes.get(codePart) || String(codePart),
        createNewConfig(scriptConfig, {
          plugins: {
            ...scriptConfig.plugins,
            [PREPARE_PLUGIN_NAME]: preparePlugin,
          },
          rules: {
            [PREPARE_RULE_ID]: "error",
            ...(!ignoreRules && scriptConfig.rules),
          },
        }),
        ignoreRules
          ? {
              ...scriptOptions,
              reportUnusedDisableDirectives: false,
            }
          : scriptOptions
      )

      messages.push(
        ...remapMessages(localMessages, extractResult.hasBOM, codePart)
      )
    }

    const languageOptions = scriptConfig.languageOptions || {}
    const parserOptions = languageOptions.parserOptions || {}
    const sourceType = languageOptions.sourceType || parserOptions.sourceType
    if (sourceType === "module") {
      for (const codePart of extractResult.code) {
        verifyCodePart(codePart)
      }
    } else {
      verifyWithSharedScopes(extractResult.code, verifyCodePart, parserOptions)
    }

    messages.sort((ma, mb) => ma.line - mb.line || ma.column - mb.column)

    return messages
  }
}

const externalHtmlPlugins = [
  { parser: "@html-eslint/parser", plugin: "@html-eslint/eslint-plugin" },
]

function tryRequire(name) {
  try {
    return require(name)
  } catch {
    return undefined
  }
}

function findExternalHtmlPluginNames(config) {
  if (!config.languageOptions || !config.languageOptions.parser) {
    return []
  }
  for (const { parser, plugin } of externalHtmlPlugins) {
    const parserModule = tryRequire(parser)
    if (config.languageOptions.parser === parserModule) {
      const pluginModule = tryRequire(plugin)
      const names = Object.keys(config.plugins).filter(
        (name) => config.plugins[name] === pluginModule
      )
      if (names.length) {
        return names
      }
    }
  }
  return []
}

function verifyExternalHtmlPlugin(
  eslintModule,
  config,
  options,
  callOriginalVerify
) {
  const htmlPluginNames = findExternalHtmlPluginNames(config)
  if (!htmlPluginNames.length) {
    return [[], config, options]
  }

  const isHtmlRule = (name) => {
    // ESLint permits slashes in scoped plugin names.
    const separator = name.startsWith("@")
      ? name.lastIndexOf("/")
      : name.indexOf("/")
    return (
      separator !== -1 && htmlPluginNames.includes(name.slice(0, separator))
    )
  }

  const htmlRules = {}
  const scriptRules = {}
  for (const [name, rule] of Object.entries(config.rules || {})) {
    const rules = isHtmlRule(name) ? htmlRules : scriptRules
    rules[name] = rule
  }

  // Inline configuration can enable rules after ESLint reads config.rules.
  const callerAllowsRule =
    typeof options.ruleFilter === "function" ? options.ruleFilter : () => true
  const htmlOptions = {
    ...options,
    ruleFilter: (rule) => isHtmlRule(rule.ruleId) && callerAllowsRule(rule),
  }
  const scriptOptions = {
    ...options,
    ruleFilter: (rule) =>
      rule.ruleId === PREPARE_RULE_ID ||
      (!isHtmlRule(rule.ruleId) && callerAllowsRule(rule)),
  }

  return [
    callOriginalVerify(
      createNewConfig(config, { rules: htmlRules }),
      htmlOptions
    ),
    createNewConfig(config, {
      languageOptions: {
        ...config.languageOptions,
        parser: eslintModule.require("espree"),
      },
      rules: scriptRules,
    }),
    scriptOptions,
  ]
}

/**
 * Creates a clone of the provided config object so it can be modified without affecting the
 * original.
 */
function createNewConfig(originalConfig, overrides) {
  // Early flat config stores normalized options in a plain object.
  if (originalConfig.constructor === Object) {
    return { ...originalConfig, ...overrides }
  }
  const options = originalConfig.toJSON()
  options.plugins = originalConfig.plugins
  options.languageOptions = originalConfig.languageOptions
  if (!options.processor) delete options.processor
  Object.assign(options, overrides)
  return new originalConfig.constructor(options)
}
