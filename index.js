'use strict';
const sonos = require('sonos');
const _ = require('underscore');
const DialServer = require('./lib/tube-server');

const sonosPlayers = {};

// Search frequency.
// Sonos devices can be added to the network at any time
// so we need search the network periodically.
const SEARCH_INTERVAL = 60 * 1000;

// Base listening port for the DIAL servers. The port value
// is incremented for each Sonos device found
let listeningPort = 3100;

/**
 * Search and collect Sonos device information, and then start a DIAL
 * server for each device found.
 */
function searchSonosDevices() {
  console.log('Searching for Sonos devices...');
  sonos.search((device, model) => {
    const deviceData = {
      ip: device.host,
      port: device.port,
      model,
    };

    device.getZoneAttrs((err, attrs) => {
      if (err) {
        console.log(`Error getting Sonos zone attributes: ${err.message}`);
        return;
      }

      // Save zone attributes
      _.extend(deviceData, attrs);

      // Get Sonos Zone information
      device.getZoneInfo((errGetZoneInfo, info) => {
        if (errGetZoneInfo) {
          console.log(`Error getting Sonos zone information: ${errGetZoneInfo.message}`);
          return;
        }

        // Save zone information
        _.extend(deviceData, info);

        // Get zone topology
        device.getTopology((errGetTopology, topoInfo) => {
          if (errGetTopology) {
            console.log(`Error getting Sonos topology: ${errGetTopology.message}`);
            return;
          }

          // Iterate all zone groups
          topoInfo.zones.forEach((group) => {
            // Is this device an actual Sonos player
            if (group.location ===
              `http://${deviceData.ip}:${deviceData.port}/xml/device_description.xml`) {
              _.extend(deviceData, group);
            }
          });

          if (!sonosPlayers[deviceData.name] && deviceData.name === 'Ritinha') {
            // Start a DIAL server
            const d = new DialServer(deviceData, listeningPort++);
            d.start(() => {
              sonosPlayers[deviceData.name] = d;
            });
          }
        });
      });
    });
  });
}

const pckg = require('./package.json');
console.log(`SonosTube - Stream from YouTube directly to your Sonos players v ${pckg.version}\n`);
searchSonosDevices();

// Refresh the search
setInterval(() => {
  searchSonosDevices();
}, SEARCH_INTERVAL);
