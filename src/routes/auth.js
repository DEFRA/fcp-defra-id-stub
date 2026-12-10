import http2 from 'node:http2'
import Joi from 'joi'
import { validateCredentials } from '../auth/credentials.js'
import { createTokens } from '../auth/token.js'
import { getPerson, getOrganisations, getSelectedOrganisation } from '../data/people.js'
import { config } from '../config/config.js'
import { AUTH_REQUEST, AUTHENTICATED, ORGANISATION_ID, PERSON, RELATIONSHIPS, ROLES } from '../config/constants/cache-keys.js'

const { constants: httpConstants } = http2
const { HTTP_STATUS_BAD_REQUEST } = httpConstants

const signIn = [{
  method: 'GET',
  path: '/dcidmtest.onmicrosoft.com/oauth2/authresp',
  options: {
    pre: [validateSession]
  },
  handler: (request, h) => {
    const authenticated = request.yar.get(AUTHENTICATED)
    const { prompt, crn, password } = request.yar.get(AUTH_REQUEST)

    if (!authenticated || prompt === 'login') {
      const loginContext = {}

      if (config.get('allowLoginQueryParams')) {
        loginContext.crn = crn
        loginContext.password = password
      }

      return h.view('sign-in', loginContext)
    }

    return h.redirect('/organisations')
  }
}, {
  method: 'POST',
  path: '/dcidmtest.onmicrosoft.com/oauth2/authresp',
  options: {
    validate: {
      payload: {
        crn: Joi.number().integer().required(),
        password: Joi.string().required()
      },
      failAction: async (request, h, _error) => h.view('sign-in', {
        message: 'Enter a valid 10-digit customer reference number (CRN) and password',
        crn: request.payload.crn
      }).code(HTTP_STATUS_BAD_REQUEST).takeover()
    },
    pre: [validateSession]
  },
  handler: async (request, h) => {
    const { crn, password } = request.payload

    const { client_id: clientId } = request.yar.get(AUTH_REQUEST)

    if (!await validateCredentials(crn, password, clientId)) {
      return h.view('sign-in', {
        message: 'Enter a valid 10-digit customer reference number (CRN) and password',
        crn: request.payload.crn
      }).code(HTTP_STATUS_BAD_REQUEST).takeover()
    }

    const person = await getPerson(crn, clientId)

    request.yar.set(PERSON, person)

    return h.redirect('/organisations')
  }
}]

const picker = [{
  method: 'GET',
  path: '/organisations',
  options: {
    pre: [validateSession]
  },
  handler: async (request, h) => {
    const person = request.yar.get(PERSON)
    const { forceReselection, relationshipId, client_id: clientId } = request.yar.get(AUTH_REQUEST)

    if (relationshipId) {
      const organisation = await getSelectedOrganisation(person.crn, { organisationId: relationshipId }, clientId)

      if (organisation) {
        return completeAuthentication(request, h, person, organisation)
      }
    }

    const organisationId = request.yar.get(ORGANISATION_ID)
    const currentOrganisation = await getSelectedOrganisation(person.crn, { organisationId }, clientId)

    if (currentOrganisation && !forceReselection) {
      return completeAuthentication(request, h, person, currentOrganisation)
    }

    const organisations = await getOrganisations(person.crn, clientId)

    if (organisations.length === 0) {
      return h.view('no-organisations')
    }

    if (organisations.length === 1) {
      return completeAuthentication(request, h, person, organisations[0])
    }

    return h.view('picker', { organisations })
  }
}, {
  method: 'POST',
  path: '/organisations',
  options: {
    validate: {
      payload: Joi.object({
        organisationId: Joi.string(),
        sbi: Joi.number().integer()
      }).xor('organisationId', 'sbi'),
      failAction: renderPickerError
    },
    pre: [validateSession]
  },
  handler: async (request, h) => {
    const person = request.yar.get(PERSON)
    const { client_id: clientId } = request.yar.get(AUTH_REQUEST)

    const organisation = await getSelectedOrganisation(person.crn, request.payload, clientId)

    if (!organisation) {
      return renderPickerError(request, h)
    }

    return completeAuthentication(request, h, person, organisation)
  }
}]

async function renderPickerError (request, h) {
  const session = validateSession(request, h)
  if (session !== h.continue) {
    return session
  }

  const { crn } = request.yar.get(PERSON)
  const { client_id: clientId } = request.yar.get(AUTH_REQUEST)
  const organisations = await getOrganisations(crn, clientId)

  return h.view('picker', {
    message: 'Choose a business',
    organisations
  }).code(HTTP_STATUS_BAD_REQUEST).takeover()
}

function validateSession (request, h) {
  const { client_id: clientId } = request.yar.get(AUTH_REQUEST) || {}

  if (!clientId) {
    const message = 'Cannot retrieve original request from session cookie.  If host is http and not localhost, ensure SECURE_COOKIE=false'
    return h.view('errors/400', {
      message
    }).code(HTTP_STATUS_BAD_REQUEST).takeover()
  }

  return h.continue
}

function completeAuthentication (request, h, person, organisation) {
  const { organisationId, sbi, name } = organisation

  const authRequest = request.yar.get(AUTH_REQUEST)
  const relationships = request.yar.get(RELATIONSHIPS) || []
  const roles = request.yar.get(ROLES) || []

  const relationship = `${organisationId}:${sbi ?? ''}:${name}:1:External:0`

  if (!relationships.includes(relationship)) {
    relationships.push(relationship)
  }

  const role = `${organisationId}:Agent:3`

  if (!roles.includes(role)) {
    roles.push(role)
  }

  const { accessCode } = createTokens(person, organisationId, relationships, roles, authRequest)

  request.yar.clear(AUTH_REQUEST)

  request.yar.set(ORGANISATION_ID, organisationId)
  request.yar.set(RELATIONSHIPS, relationships)
  request.yar.set(ROLES, roles)
  request.yar.set(AUTHENTICATED, true)

  return h.redirect(`${authRequest.redirect_uri}?code=${accessCode}&state=${authRequest.state}`)
}

export const auth = [
  ...signIn,
  ...picker
]
