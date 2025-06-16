/* eslint strict: "off" */
'use strict';

const EventEmitter = require('events')
  .EventEmitter;
const querystring = require('querystring');
const uuid = require('uuid');
const parseDuration = require('parse-duration');
const request = require('request');
const randomstring = require('randomstring');
const LongPoll = require('./long-poll');

class YouTubeDialApp extends EventEmitter {

  constructor({
    debug = true,
    name = 'YouTube TV',
    apiURL = 'https://www.youtube.com/api/lounge',
    device = 'LOUNGE_SCREEN',
    ver = 8,
    app = 'lb-v4',
    zxSize = 12,
    minRID = 10000,
    maxRID = 80000,
    theme = 'cl',
    proxy = '',
  } = {}) {
    super();

    this.uuid = uuid.v4()
      .toString();
    this.loungeIdToken = '';
    this.sid = '';
    this.gsessionId = '';
    this.aid = 0;
    this.pairingCode = '';
    this.screens = {};
    this.screenId = '';
    this.name = name;
    this.outgoingMessageQueue = [];
    this.osid = '';
    this.oaid = '';
    this.apiURL = apiURL;
    this.device = device;
    this.ver = ver;
    this.app = app;
    this.zxSize = zxSize;
    this.minRID = minRID;
    this.maxRID = maxRID;
    this.theme = theme;
    this.RID = 0;

    this.debug = debug;
    //request.debug = true;

    this.cookieJar = request.jar();
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    const requestDefaults = {
      jar: this.cookieJar,
      proxy,
      tunnel: false,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_11_5) AppleWebKit/601.6.17' +
          '(KHTML, like Gecko) Version/9.1.1 Safari/601.6.17',
        referer: 'https://www.youtube.com/tv?theme=cl',
      },
    };

    this.r = request.defaults(requestDefaults);
    this.incoming = new LongPoll({
      beforeRequest: this.incomingBeforeRequest.bind(this),
      logTag: '[In]',
      requestDefaults,
    });

    this.outgoing = new LongPoll({
      beforeRequest: this.outgoingBeforeRequest.bind(this),
      logTag: '[Out]',
      requestDefaults,
    });

    this.start('pairingCode=cd96184e-3b78-4a54-b605-4d86c70aaee4&v=0GGt-zGdfeg&t=85.9&theme=cl', () => {
      console.log('Done!');
    });
  }

  /**
   * Generate or increment a random ID
   * @returns {Number} random id
   */
  rid() {
    if (this.RID === 0) {
      this.RID = Math.floor(Math.random() * this.maxRID) + this.minRID;
    } else {
      this.RID += 1;
    }
    return this.RID;
  }

  /**
   * Generate random string needed by the API for the zx query string parameter
   * @returns {String}  random string of length `this.zxSize`
   */
  zx() {
    return randomstring.generate(this.zxSize)
      .toLowerCase();
  }

  /**
   * Build API URL with the required query string
   *
   * @param {Object} object to parse into a query string by the module `querystring.parse`
   * @returns {String} API URL
   */
  url(qsParam) {
    const qs = qsParam;

    // Add the constant API parameters to the query stirng
    qs.device = this.device;
    qs.id = this.uuid;
    qs.name = this.name;
    qs.VER = this.ver;
    qs.app = this.app;
    qs.theme = this.theme;

    // Add the loungeIdToken if we already have it
    if (this.loungeIdToken) {
      qs.loungeIdToken = this.loungeIdToken;
    }

    return `${this.apiURL}/bc/bind?${querystring.stringify(qs)}`;
  }

  /**
   * YouTube replies can contain multiple messages, format is a data length followed by JSON object
   *
   * Data length followed by JSON object
   *
   *   147
   *   [[0,["c","E014FCD4A8D5BC39","",8]
   *   ]
   *   ,[1,["S","fU_ooLII5CVXD9WcVAM8Dg"]]
   *   ,[2,["loungeStatus",{"devices":"[]","token":""}]]
   *   ,[3,["getNowPlaying"]]
   *   ]
   *
   * Or, a simple array with codes.
   *   9
   *   [0,-1,0]
   *
   */
  parseBody(rawBody) {
    const messages = [];
    let raw = rawBody;

    while (raw.length) {
      const lineEnd = raw.indexOf('\n');
      const dataSize = +raw.substr(0, lineEnd);
      raw = raw.slice(lineEnd + 1, raw.length);
      const data = raw.slice(0, dataSize)
        .toString();
      let parsedData = null;
      try {
        parsedData = JSON.parse(data, (k, v) => {
          if (typeof v === 'string' && v.indexOf('\"') !== -1) {
            // Check if value is a string with a stringified JSON Object
            return JSON.parse(v);
          }
          return v;
        });
      } catch (e) {
        this.log(`parseBody JSON Error: ${e.message}`);
      }

      if (typeof parsedData[0] === 'number') {
        // Message of the type [0,-1,1]
        messages.push({
          command: 'status',
          status: parsedData,
        });
      } else {
        for (const m of parsedData) {
          messages.push({
            index: m[0],
            command: m[1][0],
            args: m[1][1],
          });
        }
      }

      raw = raw.slice(dataSize, raw.length);
    }
    return messages;
  }

  processResponse(err, responseData, next) {
    const data = responseData;
    if (err) {
      this.log(`${data.tag} Error in request (processResponse): ${err.message}`);
      return;
    }

    const res = data.res;
    if (!res) {
      return;
    }
    if (res.statusCode === 400 && res.statusMessage === 'Unknown SID') {
      this.log(`${data.tag} Error: ${res.statusMessage}. Reset SID and Reconnecting.`);
      this.osid = this.sid;
      this.oaid = this.aid;
      this.sid = null;
    }
    if (res.statusCode === 410) {
      this.log(`${data.tag} Error: ${res.statusCode} ${res.statusMessage}`);
      this.sid = null;
      this.getLoungeToken(() => {
        next();
        return;
      });
    }
    if (res.statusCode === 401) {
      this.sid = null;
    }
    if (res.statusCode !== 200) {
      this.log(`${data.tag} Server Error: ${res.statusMessage}.`);
      next();
      return;
    }

    if (!this.isRunning()) {
      this.log(`${data.tag} App not running. Ignoring message.`);
      return;
    }
    this.log(`${data.tag} Process message.`);
    this.handleRawMessage(res.body);
    this.log(`${data.tag} Message handled.`);
    next();
    return;
  }

  handleRawMessage(body) {
    this.log(`-> Raw msg: ${body.substr(0, 70)}`);
    for (const message of this.parseBody(body)) {
      switch (message.command) {
        case 'noop':
          // ignore
          break;
        case 'c':
          if (message.args.length === 0) {
            this.log('no arguments for "c" command');
            break;
          }
          this.sid = message.args;
          this.osid = null;

          this.log(`-> c: sid= ${message.args}`);
          break;
        case 'S':
          if (message.args.length === 0) {
            this.log('no arguments for "S" command');
            break;
          }
          this.gsessionId = message.args;
          this.log(`-> S: gessionId= ${message.args}`);
          break;
        case 'status':
          this.log(`Status: ${message.status}`);
          break;
        default:
          // Check if the current message index is what we expect, which is
          // the index of the last processed message + 1
          if (message.index !== this.aid + 1) {
            if (message.index <= this.aid) {
              this.log(`Old command: ${message.index} ${message.command}`);
              return;
            }

            this.log(`Missing messages, recieved: ${message.index} expecting: ${this.aid}`);
          }

          // Update message index and handle message
          this.aid = message.index;
          this.log(`New message event: ${message.command} args:${JSON.stringify(message.args, null, 2)}`);
          this.emit(message.command, message.args);
      }
    }
  }

  // Will be called before a long polled request is made to the server
  incomingBeforeRequest() {
    const options = {
      method: 'GET',
    };

    if (this.sid) {
      // Normal connection
      this.log('[In] Normal Request');
      options.url = this.url({
        RID: 'rpc',
        SID: this.sid,
        CI: 0,
        AID: this.aid,
        gsessionid: this.gsessionId,
        TYPE: 'xmlhttp',
        zx: this.zx(),
      });
    } else {
      this.log('[In] No SID, skip request');
      options.skipRequest = true;
    }
    return options;
  }

  outgoingBeforeRequest() {
    const options = {
      method: 'POST',
      postData: {
        form: {
          count: 0,
        },
      },
    };

    if (!this.sid || !this.gsessionId) {
      /* https://www.youtube.com/api/lounge/bc/bind?device=LOUNGE_SCREEN&
         id=...&name=YouTube%20TV&
         app=lb-v4&theme=cl&capabilities&mdx-version=2&
         loungeIdToken=...&
         VER=8&v=2&RID=25648&CVER=1&zx=u83r60vkflgn&t=1 */

      this.log('No SID and gsessionId let\'s try to get it');
      if (!this.osid) {
        this.log('[Out] Previous SID not found, request new SID');
        options.url = this.url({
          RID: this.rid(),
          zx: this.zx(),
        });
      } else {
        // connection after a 400 Unknown SID error
        this.log('[Out] Request new SID after SID Error');
        options.url = this.url({
          RID: this.rid(),
          OSID: this.sid,
          OAID: this.aid,
          zx: this.zx(),
        });
      }
      return options;
    }

    const numberOfMessages = this.outgoingMessageQueue.length;

    if (!numberOfMessages) {
      // No messages to send so skip request
      options.skipRequest = true;
      return options;
    }

    options.postData.form.count = numberOfMessages;
    options.postData.form.ofs = 0;

    this.log(`[Out] # messages: ${numberOfMessages}`);
    for (let i = 0; i < numberOfMessages; i++) {
      const req = `req${i}_`;
      const message = this.outgoingMessageQueue[i];

      // Get message command
      options.postData.form[`${req}_sc`] = message.command;

      // Get all command arguments
      for (let k = 0; k < message.args; k++) {
        options.postData.form[`${req}${k}`] = message.args[k];
      }
    }
    this.outgoingMessageQueue = [];

    options.url = this.url({
      SID: this.sid,
      RID: this.rid(),
      AID: this.aid,
      gsessionid: this.gsessionId,
      zx: this.zx(),
      theme: this.theme,
    });

    this.log('[Out] Message:');
    this.log(`    ${JSON.stringify(options.postData.form, null, 2)}`);
    return options;
  }

  // Quit App
  quit() {
    this.log('App Quit');
    if (!this.running) {
      return this;
    }
    this.running = false;
    // TODO Close streams
    return this;
  }

  // Is App Running
  isRunning() {
    return this.running;
  }

  start(launchData, next) {
    this.log('App Starting...');
    const q = querystring.parse(launchData);
    this.RID = 0;

    if (typeof next !== 'function') {
      throw new Error('Start needs a callback function');
    }

    this.running = true;
    this.pairingCode = q.pairingCode;

    if (q.theme) {
      this.theme = q.theme;
    }

    if (!q.pairingCode) {
      return next(new Error('YouTube App needs a pairing code to initialize'));
    }

    this.log(`DIAL pairing code ${this.pairingCode}`);

    let position = 0;
    if (q.v) {
      this.video = q.v;
      if (q.t) {
        position = parseDuration(q.t);
      }
    }

    // The first request sends the pairing code to YouTube and
    // YouTube sets the cookies for all further requests
    this.r.get(`https://www.youtube.com/tv?${launchData}`, (errGet) => {
      this.log(`TV: [https://www.youtube.com/tv?${launchData}]`);
      this.logCookies();
      if (errGet) {
        next(errGet);
        return;
      }

      // Now that we have the Session Cookies
      // Get the screen ID
      this.getScreenId((errScreenId) => {
        if (errScreenId) {
          next(errScreenId);
          return;
        }

        // Get the Lounge Id Token for the screen
        this.getLoungeIdToken((errLoungeIdToken) => {
          if (errLoungeIdToken) {
            next(errLoungeIdToken);
            return;
          }

          // Open communication channel and get sessions IDs
          this.log('[Out] Long Poll connections starting...');
          this.outgoing.request.bind(this.outgoing)(this.processResponse.bind(this));

          this.registerScreen((errRegisterScreen) => {
            if (errRegisterScreen) {
              next(errRegisterScreen);
              return;
            }

            // Communication channel is up. Ready to start video playback
            this.log(`Emit play-video: video: ${this.video},index: 0 , pos:${position}}`);
            this.emit('play-video', {
              video: this.video,
              index: 0,
              t: q.t,
              pos: position,
            });

            this.log('[In] Long Poll connections starting...');
            this.incoming.request.bind(this.incoming)(this.processResponse.bind(this));

            this.log('[In, Out] Long Poll connections started');
            this.log('App Started');
            next(null);
          });
        });
      });
    });
    return this;
  }

  getLoungeIdToken(next) {
    if (!this.screenId) {
      return next(new Error('Screen ID is required before calling getLoungeIdToken'));
    }
    const postData = {
      form: {
        screen_ids: this.screenId,
      },
    };
    const url = `${this.apiURL}/pairing/get_lounge_token_batch`;
    this.r.post(url, postData, (errPost, res, body) => {
      this.log(`Get Lounge Token: ${url}`);
      if (errPost) {
        this.log(`Error: getLoungeIdToken(): ${errPost.message}`);
        return next(errPost);
      }
      this.logCookies();
      let obj = null;
      try {
        obj = JSON.parse(body);
      } catch (e) {
        this.quit();
        this.log(`Quit App. JSON Error: ${e.message}`);
        return next(e);
      }
      if (!obj) {
        this.quit();
        return next(new Error('getLoungeIdToken: unable to parse response body'));
      }
      this.screens = obj.screens[0];

      if (!this.screens.loungeToken) {
        this.quit();
        return next(new Error('getLoungeIdToken: loungToken not found'));
      }
      this.loungeIdToken = this.screens.loungeToken;
      this.log(`loungeIdToken: [${this.loungeIdToken}]`);
      return next(null, this.screens);
    });
    return this;
  }

  getScreenId(next) {
    this.log(`Get Screen ID: ${this.apiURL}/pairing/generate_screen_id`);
    this.r.get(`${this.apiURL}/pairing/generate_screen_id`,
      (err, req, body) => {
        if (err) {
          return next(err);
        }
        this.logCookies();
        if (!body) {
          this.quit();
          next(new Error('getScreenId recieved an empty response. ScreenId not set'));
          return this;
        }
        this.screenId = body;
        this.log(`Screen Id: [${this.screenId}]`);
        return next(null, this.screenId);
      });
    return this;
  }

  registerScreen(next) {
    if (!this.screenId || !this.pairingCode) {
      return next(new Error('Need screenId and pairingCode to register screen'));
    }
    const postData = {
      form: {
        access_type: 'permanent',
        pairing_code: this.pairingCode,
        screen_id: this.screenId,
        screen_name: 'YouTube TV',
        app: 'lb-v4',
      },
    };

    this.log('Registering screen...');
    this.r.post(`${this.apiURL}/pairing/register_pairing_code`,
      postData, (err, res, body) => {
        if (err) {
          this.log('Error: could not register pairing code');
          return next(err);
        }
        this.log('Screen registered.');
        return next(null, res, body);
      });
    return this;
  }

  // App name
  getName() {
    return this.name;
  }

  setName(name) {
    if (name) {
      this.name = name;
    }
    return this;
  }

  sendMessage(message) {
    this.outgoingMessageQueue.push(message);
    return this;
  }

  logCookies() {
    this.log(`Cookies: ${this.cookieJar.getCookieString('https://www.youtube.com')}`);
  }

  log(message) {
    if (this.debug) {
      console.log(message);
    }
  }
}

module.exports = YouTubeDialApp;
